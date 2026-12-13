/**
 * The palette guard.
 *
 * Four independent layers, each with its own negative control, so a
 * regression has to defeat all four to ship:
 *
 *   1. Every `--c-*` name is pinned to its Logsheet token, and the file
 *      holds no colour of its own, so the palette has one source and a dark
 *      "variant" cannot appear here.
 *   2. A mechanical source scan: no stock Tailwind palette utility, no
 *      IK brand/accent utility, no raw colour literal and no `dark:`
 *      variant may appear anywhere in candidate-scoped source. The file
 *      list is explicit and asserted non-empty and existent, so a bad
 *      glob fails loudly instead of passing vacuously.
 *   3. Every out-of-scope palette utility that reaches the subtree
 *      through an embedded frozen component is re-derived from those
 *      components' source and asserted covered by the compatibility
 *      block — the block cannot silently fall behind.
 *   4. WCAG 2.1 contrast arithmetic over the pairs the design actually
 *      uses, computed from the token file itself.
 */

import { describe, it, expect } from 'vitest';
import { existsSync, readFileSync, readdirSync } from 'node:fs';
import { resolve } from 'node:path';

const ROOT = resolve(__dirname, '../../../..');
const PALETTE = resolve(ROOT, 'src/styles/candidate-palette.css');

/** Every source file under a folder, tests left out. A new screen joins by existing. */
function sourcesUnder(folder: string): string[] {
  return readdirSync(resolve(ROOT, folder), { recursive: true, encoding: 'utf8' })
    .map((file) => `${folder}/${file.replace(/\\/g, '/')}`)
    .filter((file) => /\.tsx?$/.test(file) && !/\.test\.tsx?$/.test(file) && !file.includes('__tests__/'));
}

/**
 * Everything a candidate sees. The folders are read, not listed, because a hand list
 * here named eleven files out of the seventy-odd a candidate's routes reach, and missed
 * the screen they sit in during the interview. `/appeal` and `/status` are not here:
 * they hold the status names on ink with `.keep-ink` (global-palette.test.ts).
 */
const CANDIDATE_FACING = [
  'src/styles/candidate-experience.css',
  'src/styles/candidate-r1.css',
  'src/pages/CandidateJoinPage.tsx',
  'src/pages/CandidateScreeningEndedPage.tsx',
  'src/pages/PrivacyNoticePage.tsx',
  'src/pages/R1JoinPage.tsx',
  'src/pages/R1MeetBridgePage.tsx',
  'src/pages/R1BookPage.tsx',
  'src/pages/R1BookManagePage.tsx',
  ...sourcesUnder('src/components/candidate-r1'),
  ...sourcesUnder('src/components/candidate-join'),
  ...sourcesUnder('src/lib/r1'),
  ...sourcesUnder('src/lib/candidate-report'),
];

const FAMILY_REACHES: ReadonlyArray<readonly [string, RegExp]> = [
  ['a family token', /var\(--(?:moving|ready|unresolved|closed|success|warning)/],
  ['a family utility', /\b(?:bg|text|border|ring)-(?:moving|ready|unresolved|closed|success|warning)/],
  ['a family tone', /\btone(?:=["{']+|:\s*["'])(?:success|warning|info|closed|moving|ready|unresolved)/],
];
const reachedFamilies = (source: string) =>
  FAMILY_REACHES.filter(([, pattern]) => pattern.test(source)).map(([what]) => what);

/** Every source file that renders inside `.candidate-scope`. */
const CANDIDATE_SCOPE_SOURCES = [
  'src/pages/CandidatesPage.tsx',
  'src/pages/CandidateDetailPage.tsx',
  'src/pages/R1InterviewsPage.tsx',
  'src/pages/R1MeetBookingsPage.tsx',
  'src/components/r1/MeetBookingsFilters.tsx',
  'src/components/r1/MeetBookingsTable.tsx',
  'src/components/r1/MeetBookingsPublicLink.tsx',
  'src/pages/AshbyScopedReviewPage.tsx',
  'src/components/talent/CandidateShell.tsx',
  'src/components/talent/ResumeReviewBadge.tsx',
  'src/components/talent/CandidateScorecard.tsx',
  'src/components/talent/CandidateOverviewSections.tsx',
  // Renders inside `.candidate-scope` via `CandidateHeader`'s `meta` slot, so
  // it is subject to the same palette rules. The list is hand-written rather
  // than discovered, which means a new file on the candidate surface sits
  // OUTSIDE this guard until someone remembers — a reviewer caught exactly
  // that for this one.
  'src/components/talent/CandidateHeadlineFacts.tsx',
  'src/components/talent/AshbyWorkflowCard.tsx',
  'src/components/talent/TranscriptionSyncWorkspace.tsx',
  // C3 (0114): the evidence-hold banner renders inside the Review tab.
  'src/components/talent/EvidenceHoldNotice.tsx',
  'src/components/talent/Tabs.tsx',
  'src/components/talent/RecordingPlayer.tsx',
  'src/components/talent/SeekableTranscript.tsx',
  // R1 (PR-7): the Send R1 card and rounds panel render inside the Candidate
  // Detail Overview, so they are candidate-scoped like everything above.
  'src/components/r1/R1Section.tsx',
  'src/components/r1/SendR1Controls.tsx',
  'src/components/r1/R1RoundsPanel.tsx',
  'src/components/r1/IssuedLink.tsx',
  // R1-REC: the recording player keeps to the same tokens, with no motion import.
  'src/components/r1/R1RecordingPlayer.tsx',
  // M034 S10: the "Via Meet" chip on a Meet round, in the rounds panel above.
  'src/components/r1/ViaMeetTag.tsx',
  // M013 S02: each call leg of a phone session on the Review tab.
  'src/components/talent/SessionLegRow.tsx',
  // M026: the Logsheet Review workspace.
  'src/components/talent/ReviewScorecard.tsx',
  'src/components/talent/ReviewTape.tsx',
  'src/components/talent/EvidenceMark.tsx',
  'src/components/recording/ReviewCallStrip.tsx',
  'src/components/session/VerdictMark.tsx',
  'src/components/design/SurfaceCard.tsx',
  'src/components/design/Meter.tsx',
  'src/components/design/Tag.tsx',
  'src/components/design/CandidateControls.tsx',
  'src/components/design/candidate.ts',
];

/**
 * Frozen, out-of-scope components that are nevertheless mounted inside the
 * Candidate Detail Overview. Their utilities must be covered by the
 * compatibility block in the palette file.
 */
const EMBEDDED_FROZEN_SOURCES = [
  'src/components/LiveCallPanel.tsx',
  'src/components/LiveKitCallCard.tsx',
  'src/components/ui.tsx',
];

const STOCK_PALETTES =
  'gray|slate|zinc|neutral|stone|red|orange|amber|yellow|lime|green|emerald|teal|cyan|sky|blue|indigo|violet|purple|fuchsia|pink|rose|white|black';
const UTILITY_PREFIXES =
  'bg|text|border|ring|divide|from|via|to|outline|decoration|shadow|fill|stroke|placeholder|caret';

const FORBIDDEN = {
  'stock Tailwind palette utility': new RegExp(
    `\\b(?:${UTILITY_PREFIXES})-(?:${STOCK_PALETTES})(?:-\\d{2,3})?(?:\\/\\d{1,3})?\\b`,
  ),
  'IK brand/accent utility': new RegExp(
    `\\b(?:${UTILITY_PREFIXES})-(?:brand|accent)-\\d{2,3}(?:\\/\\d{1,3})?\\b`,
  ),
  'raw colour literal': /#[0-9a-fA-F]{3,8}\b|\brgba?\(|\bhsla?\(/,
  'dark: variant': /\bdark:/,
  'motion library import': /from\s+['"]motion/,
};

function read(rel: string): string {
  return readFileSync(resolve(ROOT, rel), 'utf8');
}

/** Declarations of a top-level rule whose selector is exactly `selector`. */
function ruleDeclarations(rawCss: string, selector: string): Record<string, string> {
  const css = rawCss.replace(/\r\n/g, '\n');
  const start = css.indexOf(`\n${selector} {\n`);
  expect(start, `rule "${selector}" not found`).toBeGreaterThan(-1);
  const bodyStart = css.indexOf('{', start) + 1;
  const bodyEnd = css.indexOf('\n}', bodyStart);
  expect(bodyEnd).toBeGreaterThan(bodyStart);
  const out: Record<string, string> = {};
  for (const line of css.slice(bodyStart, bodyEnd).split('\n')) {
    const m = /^\s*([\w-]+)\s*:\s*(.+?);\s*$/.exec(line);
    if (m) out[m[1]] = m[2].trim();
  }
  return out;
}

/**
 * The mapping onto Logsheet. These pairs are the contract: if the file drifts
 * from them, this test is the thing that says so. The hex values themselves
 * live once, in src/index.css, and are pinned by logsheet-tokens.test.ts.
 */
const TOKEN_MAP: Record<string, string> = {
  '--c-bg': 'var(--desk)',
  '--c-surface': 'var(--paper)',
  '--c-border': 'var(--rule-2)',
  '--c-border-light': 'var(--field)',
  '--c-ink': 'var(--ink)',
  '--c-ink-secondary': 'var(--ink-2)',
  '--c-ink-muted': 'var(--ink-3)',
  '--c-accent': 'var(--ink)',
  '--c-accent-light': 'var(--field)',
  // Added with theme Option B part 2: on the staff surfaces each equals what it replaced.
  '--c-accent-text': 'var(--ink)',
  '--c-accent-hover': 'var(--ink-2)',
  '--c-ring': 'var(--c-accent)',
  '--c-positive': 'var(--ink-2)',
  '--c-positive-light': 'var(--field)',
  '--c-negative': 'var(--danger)',
  '--c-negative-light': 'var(--paper)',
  '--c-caution': 'var(--ink-2)',
  '--c-caution-light': 'var(--field)',
  '--c-data-label-inside': 'var(--paper)',
  '--c-control-border': 'var(--control)',
};

const paletteCss = readFileSync(PALETTE, 'utf8');
const lightRule = ruleDeclarations(paletteCss, '.candidate-scope');
/** The candidate-facing pages' block (theme Option B part 2, owner 2026-12-13). */
const EXPERIENCE_SELECTOR = '.candidate-scope.candidate-experience';
const EXPERIENCE_BLOCK_RE = /\n\.candidate-scope\.candidate-experience \{\n[\s\S]*?\n\}/;
const experienceRule = ruleDeclarations(paletteCss, EXPERIENCE_SELECTOR);
const rootRule = (() => {
  const css = readFileSync(resolve(ROOT, 'src/index.css'), 'utf8').replace(/\r\n/g, '\n');
  const body = /:root \{\n([\s\S]*?)\n {2}\}/.exec(css);
  expect(body, ':root block not found').not.toBeNull();
  const out: Record<string, string> = {};
  for (const m of body![1].matchAll(/^\s*(--[\w-]+):\s*(#[0-9a-fA-F]{6})\s*;/gm)) out[m[1]] = m[2];
  return out;
})();

/* ── 1. Exact literals, and no dark variant ───────────────────────── */

describe('candidate palette tokens', () => {
  it('maps every name onto its Logsheet token exactly', () => {
    for (const [name, value] of Object.entries(TOKEN_MAP)) {
      expect(lightRule[name], `${name} drifted`).toBe(value);
    }
  });

  it('holds no colour of its own: every value is a token', () => {
    expect(paletteCss).not.toMatch(/#[0-9a-fA-F]{3,8}\b|\brgba?\(|\bhsla?\(/);
  });

  it('defines no dark variant', () => {
    expect(paletteCss).not.toMatch(/^\s*\.dark\b/m);
  });

  it('forces a light colour-scheme so native controls do not go dark', () => {
    expect(lightRule['color-scheme']).toBe('light');
  });

  it('stays on ink: the status families are not for this scope', () => {
    // These names reach the candidate-facing pages and the chips of an AI
    // judgement about one person. The internal pages' colour is written with the
    // families directly, and a candidate never sees it. `--info` is the accent
    // (theme Option B), not a family, and only the candidate-facing block below
    // may name it.
    expect(paletteCss).not.toMatch(/var\(--(?:moving|ready|unresolved|closed|success|warning)/);
    expect(paletteCss.replace(EXPERIENCE_BLOCK_RE, '')).not.toMatch(/var\(--info/);
    for (const name of ['--c-positive', '--c-positive-light', '--c-caution', '--c-caution-light', '--c-accent']) {
      expect(TOKEN_MAP[name], name).toMatch(/^var\(--(?:ink|ink-2|field)\)$/);
    }
  });

  it.each(CANDIDATE_FACING)('%s, which a candidate sees, reaches no status family', (rel) => {
    expect(reachedFamilies(read(rel))).toEqual([]);
  });

  it('reads the candidate screens from their folders, so none can sit outside this rule', () => {
    expect(CANDIDATE_FACING.length).toBeGreaterThanOrEqual(30);
    expect(CANDIDATE_FACING).toEqual(
      expect.arrayContaining([
        'src/components/candidate-r1/R1LiveView.tsx',
        'src/components/candidate-r1/R1Captions.tsx',
        'src/components/candidate-r1/R1PhaseLabel.tsx',
        'src/components/candidate-r1/R1ScenarioCard.tsx',
        'src/components/candidate-r1/R1ConsentExit.tsx',
        'src/components/candidate-join/InterviewerAura.tsx',
        'src/lib/r1/r1-room.ts',
        'src/lib/candidate-report/reportStyles.ts',
      ]),
    );
    expect(CANDIDATE_FACING.filter((rel) => /\.test\.|__tests__/.test(rel))).toEqual([]);
    for (const rel of CANDIDATE_FACING) expect(existsSync(resolve(ROOT, rel)), rel).toBe(true);
  });

  it('NEGATIVE CONTROL: the rule catches a family, however it is written', () => {
    expect(reachedFamilies('className="bg-ready-soft text-ready-text"')).toEqual(['a family utility']);
    expect(reachedFamilies('color: var(--unresolved-text);')).toEqual(['a family token']);
    expect(reachedFamilies('<Tag tone="unresolved">Waiting</Tag>')).toEqual(['a family tone']);
    expect(reachedFamilies('<StatusBadge tone={"moving"}>Waiting</StatusBadge>')).toEqual(['a family tone']);
    expect(reachedFamilies("const chip = { tone: 'closed' };")).toEqual(['a family tone']);
    // Not a family: the R1 ready button, which has a similar name.
    expect(reachedFamilies('className="r1-ready__button"')).toEqual([]);
  });

  it('leaves the app-wide semantic names alone: they are already Logsheet', () => {
    for (const name of ['--surface', '--ink', '--ink-secondary', '--ink-tertiary', '--line', '--info']) {
      expect(lightRule[name], `${name} is re-pointed`).toBeUndefined();
    }
  });
});

/* ── 2. Mechanical source guard, with a non-vacuous negative fixture ─ */

describe('candidate-scope source guard', () => {
  it('has a non-empty file list and every file exists', () => {
    expect(CANDIDATE_SCOPE_SOURCES.length).toBeGreaterThanOrEqual(15);
    for (const rel of CANDIDATE_SCOPE_SOURCES) {
      expect(existsSync(resolve(ROOT, rel)), `${rel} is missing`).toBe(true);
    }
    expect(existsSync(PALETTE)).toBe(true);
  });

  it.each(CANDIDATE_SCOPE_SOURCES)('%s uses no forbidden colour source', (rel) => {
    const source = read(rel);
    expect(source.length).toBeGreaterThan(0);
    for (const [what, pattern] of Object.entries(FORBIDDEN)) {
      const hit = pattern.exec(source);
      expect(hit?.[0] ?? null, `${rel} contains a ${what}`).toBeNull();
    }
  });

  it('NEGATIVE CONTROL: the guard actually matches known-bad source', () => {
    const bad = [
      'className="bg-gray-100 text-emerald-700"',
      'className="text-brand-700 dark:text-brand-300"',
      'const c = "#ff0000"; const d = rgba(0,0,0,.5);',
      "import { motion } from 'motion/react';",
    ].join('\n');
    const matched = Object.entries(FORBIDDEN)
      .filter(([, pattern]) => pattern.test(bad))
      .map(([what]) => what);
    expect(matched.sort()).toEqual(
      [
        'IK brand/accent utility',
        'dark: variant',
        'motion library import',
        'raw colour literal',
        'stock Tailwind palette utility',
      ].sort(),
    );
  });

  /**
   * The semantic tone colours may fill, ring and border. They may NOT be text.
   *
   * Tone is carried by tint, ring and border; the label is always ink. A tone
   * written as a text colour is how a status starts reading as a traffic light,
   * so neither is a text colour anywhere in candidate scope. The status families
   * are a separate thing, for a process state only: each has a text shade, pinned
   * at 4.5:1 on its own wash in logsheet-tokens.test.ts.
   *
   * SCOPE: this reads `text-[var(--c-…)]` utilities only. A colour applied
   * through an inline `style` — the 36px overall score is the one such site —
   * is invisible here and is covered by the pair list above instead. Both
   * halves are needed; neither is sufficient alone.
   *
   * This is the guard that would have caught `CandidateErrorState`, which
   * painted its message in the negative tone on the negative tint
   * while `Tag` — one file away, under the same written rule — did not. The
   * arithmetic list above cannot catch it on its own, because the tokens it
   * pins are the ones the design INTENDS to pair; a component is free to pair
   * two others. Only reading the source closes that gap.
   */
  const TONE_TOKENS_BANNED_AS_TEXT = ['--c-negative', '--c-positive'] as const;

  /**
   * Assembled by concatenation, never written out as one literal.
   *
   * `tailwind.config.js` scans every `.ts`/`.tsx` under `src` — test files and
   * COMMENTS included — and generates a rule for any complete arbitrary-value
   * class candidate it finds. Interpolating the token name into that form
   * produced a class whose declaration contained the un-substituted
   * placeholder, which is not valid CSS, and lightningcss failed the
   * production build on it. Building the needle from parts means the scanner
   * never sees a candidate. For the same reason this comment describes the
   * shape in prose rather than spelling it out.
   */
  const textUtilityFor = (tokenName: string) => 'text-[var(' + tokenName + ')]';

  it.each(TONE_TOKENS_BANNED_AS_TEXT)('%s is never used as a text colour', (tokenName) => {
    const needle = textUtilityFor(tokenName);
    const offenders = CANDIDATE_SCOPE_SOURCES.filter((rel) => read(rel).includes(needle));
    expect(offenders).toEqual([]);
  });

  it('NEGATIVE CONTROL: that ban matches the exact string it forbids', () => {
    const needle = textUtilityFor('--c-negative');
    const bad = '<p className="text-sm ' + needle + '">boom</p>';
    expect(bad.includes(needle)).toBe(true);
    // …and the needle really is the utility form, not a near-miss.
    expect(needle).toBe(['text-[var(', '--c-negative', ')]'].join(''));
  });

  it('candidate-scoped source consumes the palette through --c-* tokens', () => {
    const consumers = CANDIDATE_SCOPE_SOURCES.filter((f) => f.endsWith('.tsx'));
    const using = consumers.filter((rel) => /var\(--c-[\w-]+\)/.test(read(rel)));
    expect(using.length).toBeGreaterThanOrEqual(10);
  });
});

/* ── 3. The embedded-frozen-component compatibility block ─────────── */

describe('embedded out-of-scope compatibility block', () => {
  const utilityPattern = new RegExp(
    `(?:hover:|focus:|focus-visible:|disabled:|placeholder:)?\\b(?:${UTILITY_PREFIXES})-(?:${STOCK_PALETTES}|brand|accent)(?:-\\d{2,3})?(?:\\/\\d{1,3})?\\b`,
    'g',
  );

  it('covers every palette utility the frozen embedded components use', () => {
    const used = new Set<string>();
    for (const rel of EMBEDDED_FROZEN_SOURCES) {
      for (const hit of read(rel).matchAll(utilityPattern)) used.add(hit[0]);
    }
    expect(used.size).toBeGreaterThan(10);

    const uncovered = [...used].filter((utility) => {
      // Tailwind escapes `:` and `/` in generated class names.
      const escaped = utility.replace(/:/g, '\\:').replace(/\//g, '\\/');
      return !paletteCss.includes(`.candidate-scope .${escaped}`);
    });
    expect(uncovered.sort()).toEqual([]);
  });
});

/* ── 4. WCAG 2.1 contrast, computed from the token file ───────────── */

function relativeLuminance(hex: string): number {
  const h = hex.replace('#', '');
  const channels = [0, 2, 4].map((i) => parseInt(h.slice(i, i + 2), 16) / 255);
  const linear = channels.map((c) =>
    c <= 0.04045 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4,
  );
  return 0.2126 * linear[0] + 0.7152 * linear[1] + 0.0722 * linear[2];
}

export function contrastRatio(a: string, b: string): number {
  const la = relativeLuminance(a);
  const lb = relativeLuminance(b);
  const [hi, lo] = la > lb ? [la, lb] : [lb, la];
  return (hi + 0.05) / (lo + 0.05);
}

/** Resolve a `--c-*` name to the hex its Logsheet token declares. */
function token(name: string): string {
  const raw = lightRule[name];
  expect(raw, `${name} is not declared`).toBeTruthy();
  const alias = /^var\((--[\w-]+)\)$/.exec(raw);
  expect(alias, `${name} should be a token`).not.toBeNull();
  const hex = rootRule[alias![1]];
  expect(hex, `${alias![1]} is not a hex in index.css`).toBeTruthy();
  return hex;
}

/** [foreground, background, minimum ratio, what it is]. */
const CONTRAST_PAIRS: Array<[string, string, number, string]> = [
  // Body text, 4.5:1 (WCAG 1.4.3).
  ['--c-ink', '--c-surface', 4.5, 'primary text on a card'],
  ['--c-ink', '--c-bg', 4.5, 'primary text on the desk'],
  ['--c-ink', '--c-border-light', 4.5, 'primary text in a shaded field'],
  ['--c-ink-secondary', '--c-surface', 4.5, 'secondary text on a card'],
  ['--c-ink-secondary', '--c-bg', 4.5, 'secondary text on the desk'],
  ['--c-ink-secondary', '--c-border-light', 4.5, 'secondary text in a shaded field'],
  ['--c-ink-secondary', '--c-border', 4.5, 'label on a disabled candidate button'],
  ['--c-ink-muted', '--c-surface', 4.5, 'muted text on a card'],
  ['--c-ink-muted', '--c-bg', 4.5, 'muted text on the desk'],
  ['--c-ink-muted', '--c-border-light', 4.5, 'muted text in a shaded field'],
  ['--c-accent', '--c-surface', 4.5, 'links on a card'],
  ['--c-accent', '--c-bg', 4.5, 'links on the desk'],
  ['--c-data-label-inside', '--c-accent', 4.5, 'label on a primary button'],
  ['--c-data-label-inside', '--c-negative', 4.5, 'label on a filled fault'],
  ['--c-caution', '--c-caution-light', 4.5, 'caution badge text'],
  ['--c-negative', '--c-negative-light', 4.5, 'fault text on its ground'],
  ['--c-negative', '--c-surface', 4.5, 'fault text on a card'],
  // Non-text UI, 3:1 (WCAG 1.4.11).
  ['--c-negative', '--c-bg', 3, 'error-state border vs the desk'],
  ['--c-ink', '--c-border-light', 3, 'strong meter fill vs its track'],
  ['--c-ink-secondary', '--c-border-light', 3, 'fair meter fill vs its track'],
  ['--c-ink-muted', '--c-border-light', 3, 'low meter fill vs its track'],
  ['--c-control-border', '--c-border-light', 3, 'pipeline fill vs its track'],
  ['--c-control-border', '--c-surface', 3, 'input/select/button boundary'],
  ['--c-accent', '--c-surface', 3, 'focus ring vs the card'],
];

/**
 * A pairing this design DELIBERATELY does not use, with the sub-threshold
 * number that is the reason. A rule kept only in a comment is a rule that gets
 * broken; asserting the rejected number keeps the ban checkable.
 */
const REJECTED_TEXT_PAIRS: Array<[string, string, string]> = [
  ['--c-border', '--c-surface', 'the hairline as a control boundary'],
  ['--c-control-border', '--c-surface', 'the control edge as small text'],
];

/**
 * Below 3:1, and kept: theme Option B's control grey (#8b8a83, the owner's
 * reference pixel) on its desk (#eceae2). A candidate page draws its controls on
 * the paper sheet, where the edge is 3.46:1; this pins the desk figure so a
 * change is noticed (docs/design/theme-option-b-decision-2026-12-13.md).
 */
const SHORTFALL_PAIRS: Array<[string, string, number, number, string]> = [
  ['--c-control-border', '--c-bg', 3, 2.88, 'control boundary on the desk'],
];

describe('candidate palette contrast (WCAG 2.1)', () => {
  it.each(SHORTFALL_PAIRS)(
    'SHORTFALL: %s on %s misses %s:1 at %s (%s)',
    (fg, bg, floor, stated) => {
      const ratio = contrastRatio(token(fg), token(bg));
      expect(ratio).toBeLessThan(floor);
      expect(ratio).toBeCloseTo(stated, 2);
    },
  );

  it.each(CONTRAST_PAIRS)(
    '%s on %s clears %s:1 (%s)',
    (fg, bg, minimum) => {
      const ratio = contrastRatio(token(fg), token(bg));
      expect(Number(ratio.toFixed(2))).toBeGreaterThanOrEqual(minimum);
    },
  );

  it.each(REJECTED_TEXT_PAIRS)(
    'REJECTED: %s on %s is below AA for normal text (%s)',
    (fg, bg) => {
      // If one ever clears 4.5 the palette changed underneath us.
      expect(contrastRatio(token(fg), token(bg))).toBeLessThan(4.5);
    },
  );

  it('NEGATIVE CONTROL: a deliberately weak pair fails the same assertion', () => {
    const ratio = contrastRatio('#777777', '#888888');
    expect(ratio).toBeLessThan(4.5);
    expect(ratio).toBeLessThan(3);
  });

  it('NEGATIVE CONTROL: the maths matches the published reference values', () => {
    // WCAG's own worked examples: black on white is exactly 21:1, and a
    // colour against itself is exactly 1:1.
    expect(contrastRatio('#000000', '#ffffff')).toBeCloseTo(21, 5);
    expect(contrastRatio('#4E6BA6', '#4E6BA6')).toBeCloseTo(1, 5);
  });
});

/* ── 4b. The candidate-facing pages: theme Option B's action colour ── */

/** A token of index.css followed through its aliases (`--info` -> `--voice-mark` -> hex). */
function indexHex(name: string): string {
  const css = readFileSync(resolve(ROOT, 'src/index.css'), 'utf8');
  let current = name;
  for (let hop = 0; hop < 5; hop += 1) {
    const value = new RegExp(`\\s${current}:\\s*([^;]+);`).exec(css)?.[1]?.trim();
    expect(value, `${current} is declared in index.css`).toBeTruthy();
    if (/^#[0-9a-fA-F]{6}$/.test(value!)) return value!;
    const alias = /^var\((--[\w-]+)\)$/.exec(value!);
    expect(alias, `${current}: ${value} is a hex or an alias`).not.toBeNull();
    current = alias![1];
  }
  throw new Error(`${name}: too many aliases`);
}

/** A `--c-*` name on the candidate-facing pages: their own value, else the scope's. */
function experienceHex(name: string): string {
  const raw = experienceRule[name] ?? lightRule[name];
  const alias = /^var\((--[\w-]+)\)$/.exec(raw ?? '');
  expect(alias, `${name} should be a token`).not.toBeNull();
  return alias![1].startsWith('--c-') ? experienceHex(alias![1]) : indexHex(alias![1]);
}

describe('the candidate-facing pages (theme Option B, "Every page, candidates too")', () => {
  it('re-points exactly the accent names, and only there', () => {
    expect(experienceRule).toEqual({
      '--c-accent': 'var(--info)',
      '--c-accent-text': 'var(--info-text)',
      '--c-accent-hover': 'var(--info-text)',
      '--c-accent-light': 'var(--accent-tint)',
      '--c-ring': 'var(--ink)',
    });
    // The block's colours are the palette's: the terracotta pair and its tint.
    expect(experienceHex('--c-accent').toLowerCase()).toBe('#d97757');
    expect(experienceHex('--c-accent-text').toLowerCase()).toBe('#9c563f');
    expect(experienceHex('--c-accent-light').toLowerCase()).toBe('#fbefe9');
  });

  it('is what the candidate chrome renders: R1Shell and the join page carry both classes', () => {
    expect(read('src/components/candidate-r1/R1Screens.tsx')).toMatch(/className=\{`candidate-experience candidate-shell candidate-scope r1-shell/);
    expect(read('src/pages/CandidateJoinPage.tsx')).toContain('className="candidate-experience candidate-shell candidate-scope"');
    expect(read('src/pages/CandidateScreeningEndedPage.tsx')).toContain('className="candidate-experience candidate-shell candidate-scope"');
    // No staff source asks for the candidate-facing block.
    for (const rel of CANDIDATE_SCOPE_SOURCES) expect(read(rel), rel).not.toMatch(/candidate-experience/);
  });

  it('prints words in the accent in its text shade and fills with the mark', () => {
    const css = read('src/styles/candidate-experience.css') + read('src/styles/candidate-r1.css');
    // Every `color:` that names the accent names the text shade.
    expect([...css.matchAll(/(?:^|[\s;{])color:\s*var\(--c-accent\)/g)]).toEqual([]);
    for (const selector of ['.candidate-eyebrow', '.candidate-back', '.candidate-caption small', '.r1-link-button', '.r1-ended__note a']) {
      const rule = new RegExp(`${selector.replace(/[.]/g, '\\.')} \\{[^}]*color: var\\(--c-accent-text\\)`);
      expect(css, selector).toMatch(rule);
    }
    expect(css).toMatch(/\.candidate-primary-cta \{[^}]*background: var\(--c-accent\);[^}]*color: var\(--c-data-label-inside\)/);
    expect(css).toMatch(/\.candidate-primary-cta:hover:not\(:disabled\) \{ background: var\(--c-accent-hover\); \}/);
    expect(css).toMatch(/\.r1-ready__button:hover:not\(\[aria-disabled="true"\]\) \{ background: var\(--c-accent-hover\); \}/);
  });

  /** [foreground, background, minimum, what it is], on the candidate-facing pages. */
  const EXPERIENCE_PAIRS: Array<[string, string, number, string]> = [
    ['--c-accent-text', '--c-surface', 4.5, 'an eyebrow, a link or a speaker label on a card'],
    ['--c-accent-text', '--c-bg', 4.5, 'words in the accent on the desk'],
    ['--c-data-label-inside', '--c-accent-hover', 4.5, 'white on a hovered primary button'],
    ['--c-ink', '--c-accent-light', 4.5, 'the role-play clock and phase label on the tint'],
    ['--c-ink-secondary', '--c-accent-light', 4.5, 'the role-play phase detail on the tint'],
    ['--c-accent', '--c-surface', 3, 'a filled control, the phase edge or a bullet on the card'],
    ['--c-ring', '--c-bg', 3, 'a focus ring on the desk'],
    ['--c-ring', '--c-surface', 3, 'a focus ring on the card'],
  ];

  it.each(EXPERIENCE_PAIRS)('%s on %s clears %s:1 (%s)', (fg, bg, minimum) => {
    const ratio = contrastRatio(experienceHex(fg), experienceHex(bg));
    expect(Number(ratio.toFixed(2))).toBeGreaterThanOrEqual(minimum);
  });

  it('EXCEPTION: white on the terracotta fill is 3.12:1, the owner\'s recorded decision ("white text, as pictured")', () => {
    const ratio = contrastRatio(experienceHex('--c-data-label-inside'), experienceHex('--c-accent'));
    expect(ratio).toBeLessThan(4.5);
    expect(ratio).toBeGreaterThanOrEqual(3);
    expect(ratio).toBeCloseTo(3.12, 2);
  });

  it('REJECTED: the terracotta mark as words, and as a ring on the desk', () => {
    expect(contrastRatio(experienceHex('--c-accent'), experienceHex('--c-surface'))).toBeLessThan(4.5);
    expect(contrastRatio(experienceHex('--c-accent'), experienceHex('--c-bg'))).toBeLessThan(3);
  });
});

/* ── 5. The frozen shared primitives stay independent ─────────────── */

describe('frozen shared files', () => {
  const FROZEN = [
    'src/components/Scorecard.tsx',
    'src/components/ui.tsx',
    'tailwind.config.js',
  ];

  it('exists and knows nothing about the candidate scope', () => {
    for (const rel of FROZEN) {
      expect(existsSync(resolve(ROOT, rel)), `${rel} is missing`).toBe(true);
      const source = read(rel);
      expect(source).not.toMatch(/candidate-scope/);
      expect(source).not.toMatch(/--c-[\w-]+/);
      expect(source).not.toMatch(/SurfaceCard|CandidateScorecard|\bMeter\b/);
    }
  });

  it('is not imported by any candidate-scoped component', () => {
    for (const rel of CANDIDATE_SCOPE_SOURCES) {
      const source = read(rel);
      expect(source, `${rel} still imports the frozen ui primitives`).not.toMatch(
        /from\s+['"][./]*(?:components\/)?ui['"]/,
      );
      expect(source, `${rel} still renders the legacy Scorecard`).not.toMatch(
        /from\s+['"][./]*(?:components\/)?Scorecard['"]/,
      );
    }
  });

  it('the app-wide token file imports the palette and nothing else', () => {
    const indexCss = read('src/index.css');
    const imports = indexCss.match(/^@import .+$/gm) ?? [];
    expect(imports).toEqual(["@import './styles/candidate-palette.css';"]);
  });
});

/* ── 6. Motion budget ─────────────────────────────────────────────── */

describe('motion budget', () => {
  it('animates nothing in candidate scope but the loading spinner', () => {
    const animated: string[] = [];
    for (const rel of CANDIDATE_SCOPE_SOURCES) {
      for (const hit of read(rel).matchAll(/\banimate-[\w-]+/g)) {
        animated.push(`${rel}:${hit[0]}`);
      }
    }
    expect(animated).toEqual([
      'src/components/talent/RecordingPlayer.tsx:animate-spin',
      'src/components/talent/ReviewTape.tsx:animate-spin',
      'src/components/design/CandidateControls.tsx:animate-spin',
    ]);
  });

  it('inherits the global reduced-motion collapse', () => {
    const indexCss = read('src/index.css');
    expect(indexCss).toMatch(/@media \(prefers-reduced-motion: reduce\)/);
    expect(indexCss).toMatch(/animation-duration: 0\.01ms !important/);
    // Transitions are switched off, not shortened: a sliver gives every element one (index.css).
    expect(indexCss).toMatch(/transition-duration: 0s !important/);
  });

  it('adds no keyframes or transition of its own to the palette file', () => {
    expect(paletteCss).not.toMatch(/@keyframes|animation:|transition:/);
  });
});

/* ── 7. Why this arithmetic is the ONLY contrast guard ────────────── */

describe('axe cannot check contrast under jsdom', () => {
  /**
   * This is not a disclaimer, it is a pinned fact.
   *
   * axe-core's `color-contrast` rule needs a canvas to resolve computed
   * colours, so under jsdom it aborts and reports the node as INCOMPLETE
   * rather than as a violation. `toHaveNoViolations` asserts only on
   * `violations`, which means every axe suite in this repo is structurally
   * incapable of failing on contrast — a genuinely failing pair sails
   * through all four of them. That is exactly how `CandidateErrorState`
   * shipped a 3.94:1 pairing past four green axe suites.
   *
   * So the pair list above is not a convenience, it is the whole guard, and
   * it must enumerate every pair the components actually render.
   *
   * Asserting the limitation keeps it honest in both directions: if axe ever
   * gains this capability under jsdom, THIS test fails and tells us the
   * arithmetic list is no longer the only line of defence.
   */
  it('reports a genuinely failing pair as incomplete, never as a violation', async () => {
    const { default: axe } = await import('axe-core');
    document.body.innerHTML =
      '<div style="background-color:#f7edf0">' +
      '<p style="color:#b45a72;font-size:14px">rose on its own tint</p>' +
      '</div>';
    const result = await axe.run(document.body, { runOnly: ['color-contrast'] });
    document.body.innerHTML = '';

    // The pair really is below AA.
    expect(contrastRatio('#b45a72', '#f7edf0')).toBeLessThan(4.5);
    // …and axe still finds nothing to fail on.
    expect(result.violations).toHaveLength(0);
    expect(result.incomplete.length).toBeGreaterThan(0);
  });
});
