/**
 * R64: a fixed sentence may only send a person to a page that exists under that name in the web menu.
 * "the Phone page" once stood in every halt sentence although the halt button is in Mission Control.
 */
import { readdirSync, readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';

const ROOT = new URL('../', import.meta.url);
const LAYOUT = readFileSync(new URL('../../../../../web/src/components/Layout.tsx', import.meta.url), 'utf8');
const HALT_CONTROL = readFileSync(new URL('../../../../../web/src/components/mission-control/OperatorHaltControl.tsx', import.meta.url), 'utf8');

/** What Hiku's sentences say, and the web's own words that prove the page is there. */
const PAGES: Record<string, RegExp> = {
  'the Agents page': /'Agents'/,
  'the Candidates page': /'Candidates'/,
  'Live Jobs': /Ashby Live Jobs/,
  'Mission Control': /Mission Control/,
};

const sources = [
  ...readdirSync(ROOT).filter((f) => f.endsWith('.ts')).map((f) => new URL(f, ROOT)),
  ...readdirSync(new URL('tools/', ROOT)).filter((f) => f.endsWith('.ts')).map((f) => new URL(`tools/${f}`, ROOT)),
].map((url) => ({ name: url.pathname.split('/').pop()!, text: readFileSync(url, 'utf8') }));

describe('page names in fixed sentences (R64)', () => {
  it('every page Hiku names is in the web menu', () => {
    for (const [name, proof] of Object.entries(PAGES)) expect(LAYOUT, name).toMatch(proof);
    expect(HALT_CONTROL).toContain('Halt all calling');
  });

  it('slice M: every page name the attention list hands the model is the menu\'s own name for that link', async () => {
    const { ATTENTION_PAGE_NAMES } = await import('../mine/attention.js');
    for (const [link, name] of Object.entries(ATTENTION_PAGE_NAMES)) {
      expect(LAYOUT, `${link} -> ${name}`).toContain(`[/^\\/${link.slice(1)}/, '${name}']`);
    }
    expect(ATTENTION_PAGE_NAMES['/ashby-mission-control']).toBe('Ashby Live Jobs');
  });

  it('no sentence names another "... page"', () => {
    const found: string[] = [];
    for (const { name, text } of sources) {
      for (const m of text.matchAll(/\b(?:on|in|open|check) the ([A-Z][A-Za-z]*(?: [A-Z][A-Za-z]*)*) page\b/gi)) {
        if (/^[A-Z]/.test(m[1]) && !(`the ${m[1]} page` in PAGES)) found.push(`${name}: ${m[0]}`);
      }
    }
    expect(found).toEqual([]);
  });

  it("Lexy's round is \"AI screening\" on staff pages, never \"AI interview\"", () => {
    const found = sources.filter(({ text }) => /\bAI interview(?:s|\b)/i.test(text)).map(({ name }) => name);
    expect(found).toEqual([]);
  });

  it('the chat home page does not promise a test call (there is no such tool)', () => {
    const copy = readFileSync(new URL('../../../../../web/src/lib/hiku/copy.ts', import.meta.url), 'utf8');
    const intro = /homeIntro:\s*'([^']+)'/.exec(copy)?.[1];
    // R68 / R70: the companion's one plain line (candidates, agents and calls, or an agent set up).
    expect(intro).toMatch(/candidates, agents and calls/);
    expect(intro).not.toMatch(/test call/i);
  });
});
