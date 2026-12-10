/**
 * The app drawn at 80% (owner, 2026-12-10): one scale class on each staff shell, at 1024px and wider,
 * with the candidate page's type rules, and never on a candidate-facing or public page. The browser
 * behaviour (the drawn sizes, pop-ups, focus) is pinned in e2e; this file pins the contract in the source.
 */
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { describe, expect, it } from 'vitest';

const WEB = resolve(__dirname, '..', '..');
const read = (rel: string) => readFileSync(resolve(WEB, rel), 'utf8').replace(/\r\n/g, '\n');
const css = read('src/index.css');
const declarations = css.replace(/\/\*[\s\S]*?\*\//g, '');

/**
 * The scale block: `@media (min-width: 1024px)` holding `@supports (zoom: 0.8)` holding `.app-scale-80 {`.
 * A browser without `zoom` gets the unscaled app, so nothing of the scale may sit outside the `@supports`.
 */
function scaleMedia(): string {
  const start = declarations.indexOf('@media (min-width: 1024px) {\n@supports (zoom: 0.8) {\n  .app-scale-80 {');
  expect(start, 'the scale block is not inside the 1024px media query and the zoom support query').toBeGreaterThan(-1);
  let depth = 0;
  for (let i = declarations.indexOf('{', start); i < declarations.length; i += 1) {
    if (declarations[i] === '{') depth += 1;
    if (declarations[i] === '}') depth -= 1;
    if (depth === 0) return declarations.slice(start, i + 1);
  }
  throw new Error('unclosed media block');
}

/** `selector → font-size` for the rules of one prefix (`.type-dense` or `.app-scale-80`). */
function sizes(source: string, prefix: string): Map<string, string> {
  const out = new Map<string, string>();
  const rule = /([^{}]+)\{([^}]*)\}/g;
  for (const match of source.matchAll(rule)) {
    const size = /font-size:\s*([\d.]+rem)/.exec(match[2]);
    if (!size) continue;
    for (const selector of match[1].split(',').map((s) => s.trim())) {
      const step = new RegExp(`^${prefix.replace('.', '\\.')} \\.(text-[a-z]+)$`).exec(selector);
      if (step) out.set(step[1], size[1]);
    }
  }
  return out;
}

describe('the scale class', () => {
  it('draws at 0.8 and names its factor, at 1024px and wider only, where zoom is supported', () => {
    const block = scaleMedia();
    expect(block).toMatch(/\.app-scale-80 \{\s*zoom: 0\.8;\s*--app-zoom: 0\.8;\s*\}/);
    // Nowhere outside that block: no zoom, no factor, no type step.
    const rest = declarations.replace(block, '');
    expect(rest).not.toMatch(/\.app-scale-80 \{[^}]*zoom/);
    expect(rest).not.toMatch(/--app-zoom:/);
    expect(rest).not.toMatch(/\.app-scale-80 \.text-/);
  });

  it('marks the list option the arrows are on, and the Scorebar row being edited, as drawn', () => {
    const block = scaleMedia();
    expect(block).toContain('.app-scale-80 .shadow-\\[inset_0_0_0_2px_var\\(--info\\)\\] {\n    --tw-shadow: inset 0 0 0 2.5px var(--info);');
    expect(block).toContain('.focus-within\\:shadow-\\[inset_0_0_0_1\\.5px_var\\(--info\\)\\]:focus-within {\n    --tw-shadow: inset 0 0 0 1.875px var(--info);');
  });

  it('gives every staff page the candidate page type steps, and lets type-dense and type-denser win', () => {
    const block = scaleMedia();
    const shell = sizes(block, '.app-scale-80');
    const dense = sizes(declarations.replace(block, ''), '.type-dense');
    expect([...shell.keys()].sort()).toEqual([...dense.keys()].sort());
    for (const [step, size] of dense) expect(shell.get(step), step).toBe(size);
    // Equal specificity: the later rule wins, so the shell's come first.
    expect(css.indexOf('.app-scale-80 .text-sm')).toBeLessThan(css.indexOf('.type-dense .text-sm'));
    expect(css.indexOf('.app-scale-80 .text-sm')).toBeLessThan(css.indexOf('.type-denser .text-sm'));
  });

  it('keeps keyboard focus 2px as drawn: outlines, rings and inset shadows', () => {
    const block = scaleMedia();
    expect(block).toMatch(/\.app-scale-80\.app-scale-80 :focus-visible \{\s*outline-width: 2\.5px !important;/);
    expect(block).toMatch(/\.focus-visible\\:ring-2:focus-visible[\s\S]*?calc\(2\.5px \+ var\(--tw-ring-offset-width\)\)/);
    expect(block).toMatch(/inset 0 0 0 2\.5px var\(--info\)/);
  });

  it('is gone from the candidate page, which now takes it from its shell', () => {
    expect(read('src/pages/CandidateDetailPage.tsx')).not.toMatch(/page-scale-80/);
    expect(declarations).not.toMatch(/page-scale-80/);
  });
});

describe('where it is applied', () => {
  it('sits on the root of Layout, of the shared viewer shell and of the Ashby review', () => {
    expect(read('src/components/Layout.tsx')).toMatch(/<div className="app-scale-80 app-ground flex /);
    expect(read('src/components/ProtectedRoute.tsx')).toMatch(/data-shared-viewer-shell=""[\s\S]{0,200}className="app-scale-80 app-ground /);
    const ashby = read('src/pages/AshbyScopedReviewPage.tsx');
    expect(ashby.match(/<CandidateShell as="main"[^>]*className="app-scale-80 /g)).toHaveLength(3);
  });

  it.each([
    'src/pages/LoginPage.tsx',
    'src/pages/UnauthorizedPage.tsx',
    'src/pages/SharedOnlyPage.tsx',
    'src/pages/PrivacyNoticePage.tsx',
    'src/pages/CandidateJoinPage.tsx',
    'src/pages/R1JoinPage.tsx',
    'src/pages/R1MeetBridgePage.tsx',
    'src/pages/R1BookPage.tsx',
    'src/pages/R1BookManagePage.tsx',
    'src/pages/CandidateScreeningEndedPage.tsx',
    'src/pages/StatusPage.tsx',
    'src/pages/AppealPage.tsx',
    'src/pages/NotFoundPage.tsx',
  ])('%s, a public or candidate page, is never scaled', (rel) => {
    expect(read(rel)).not.toMatch(/app-scale-80/);
  });
});

describe('a height that means the window', () => {
  // Inside the zoom a viewport unit is drawn at 0.8 as well, so each one divides by the factor.
  it.each([
    ['src/components/Layout.tsx', 2],
    ['src/components/ProtectedRoute.tsx', 1],
    ['src/components/design/Dialog.tsx', 1],
    ['src/components/phone-calendar/PhoneSlotDialog.tsx', 1],
    ['src/components/r1-review/RecordingPanel.tsx', 1],
    ['src/components/talent/TranscriptionSyncWorkspace.tsx', 1],
  ])('%s divides its viewport heights by --app-zoom', (rel, count) => {
    const source = read(rel);
    expect(source.match(/v?d?vh\/var\(--app-zoom,1\)/g) ?? []).toHaveLength(count);
  });

  it('the screening console scroll box too', () => {
    expect(read('src/pages/ScreeningPage.tsx')).toMatch(/maxHeight="calc\(60vh \/ var\(--app-zoom, 1\)\)"/);
  });
});
