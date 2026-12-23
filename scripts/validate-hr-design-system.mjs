#!/usr/bin/env node
/**
 * The design-system gate: Logsheet (docs/design/hiku-glass-design-system.md).
 *
 * Offline and dependency-free. It reads the stylesheets and the web source and
 * refuses anything that would quietly undo the approved system. Each check here
 * is a port of the old gate or a rule the direction added:
 *
 *   palette anchors      every token at its approved value, the go green kept
 *   no alternate dark    no `.dark` rule, no `dark:` utility, no class strategy
 *   routed surfaces      every expected route still present in App.tsx
 *   visual references    any reference file passed on the command line exists
 *
 *   contrast             every declared pair, computed from the tokens
 *   one voice            the orange lives in one pair of tokens, in one file
 *   raw colour           no hex, rgb or hsl outside the tokens; no stock Tailwind hue
 *   verdicts             a verdict and a rating take their family, by the one map:
 *                        never crimson, never the voice, never `moving`
 *   surfaces             no blur, gradient or fixed ground; shadows float, in the
 *                        stylesheets and in source
 *   radii                sheet 8, box and control 4, chip 3, evidence 2, everywhere
 *   motion               no entrance, reveal, count-up or motion library, in any
 *                        stylesheet or in source; overlays kept; the two named
 *                        ambient animations of the Priority assistant launcher,
 *                        on opacity and transform only, off under reduced motion
 *   shell                skip link, forced-colours rule, 2px ink focus outline
 *   type                 width axis, scale, weights, mono allow-list, no tracking,
 *                        no uppercase, in the stylesheets and in source
 */
import { existsSync, readFileSync, readdirSync } from 'node:fs';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

// Theme Option B, "terracotta leads" (owner, 2026-12-13): the reference palette of the approved
// pictures, with each text shade the smallest deepening of its hue that reads 4.5:1 on every
// ground it is printed on. docs/design/theme-option-b-decision-2026-12-13.md.
export const TOKENS = {
  '--desk': '#eceae2',
  '--paper': '#ffffff',
  '--field': '#f3f3ee',
  '--rule': '#e6e3da',
  '--rule-2': '#d6d2c6',
  '--control': '#8b8a83',
  '--ink': '#1f1e1e',
  '--ink-2': '#5c5b57',
  '--ink-3': '#5c5b57',
  '--voice': '#9c563f',
  '--voice-mark': '#d97757',
  '--wash': '#fbf0dc',
  '--accent-tint': '#fbefe9',
  '--ai': '#8b8a83',
  '--danger': '#b23f37',
  '--plate': '#ffffff',
  // `--go` / `--go-strong`: the "Resume calling" green, added at the owner's
  // request of 2026-09-29 ("resume button must read as green"). A fill for white
  // text only (5.11:1 / 6.01:1).
  '--go': '#3c7a56',
  '--go-strong': '#366e4d',
  // The four status families: the owner's request of 2026-11-06, in the Option B hues.
  '--moving': '#3266c9',
  '--moving-light': '#99b3e4',
  '--moving-text': '#3265c7',
  '--moving-deep': '#204181',
  '--moving-soft': '#e6edf9',
  '--ready': '#3c7a56',
  '--ready-light': '#94b6a2',
  '--ready-text': '#3a7553',
  '--ready-soft': '#e8efeb',
  '--unresolved': '#b4761c',
  '--unresolved-light': '#d6b482',
  '--unresolved-text': '#905e16',
  '--unresolved-soft': '#fbf0dc',
  '--closed': '#8b8a83',
  '--closed-light': '#d6d2c6',
  '--closed-text': '#5c5b57',
  '--closed-soft': '#efede6',
};

/**
 * [foreground, background, minimum]: text 4.5:1, marks and control edges 3:1.
 *
 * Under these on purpose, recorded in the Option B decision and pinned in logsheet-tokens.test.ts:
 * white on the terracotta fill (3.12, the owner's text exception, held at 3 below), --control on
 * the desk (2.88), the terracotta outline on the field (2.80) and on the desk (2.59; the sidebar's
 * rings are ink), and --ready-light on paper (2.22).
 */
export const CONTRAST_PAIRS = [
  ['--ink', '--paper', 4.5],
  ['--ink', '--field', 4.5],
  ['--ink', '--desk', 4.5],
  ['--ink', '--wash', 4.5],
  ['--ink-2', '--paper', 4.5],
  ['--ink-2', '--field', 4.5],
  ['--ink-2', '--desk', 4.5],
  ['--ink-2', '--wash', 4.5],
  ['--ink-3', '--paper', 4.5],
  ['--ink-3', '--field', 4.5],
  ['--ink-3', '--desk', 4.5],
  ['--voice', '--paper', 4.5],
  ['--voice', '--field', 4.5],
  ['--voice', '--desk', 4.5],
  ['--voice', '--wash', 4.5],
  ['--voice', '--accent-tint', 4.5],
  ['--paper', '--ink', 4.5],
  ['--danger', '--paper', 4.5],
  ['--danger', '--accent-tint', 4.5],
  ['--paper', '--danger', 4.5],
  ['--paper', '--go', 4.5],
  ['--paper', '--go-strong', 4.5],
  // The owner's one text exception (2026-12-13): white on the terracotta fill, as pictured.
  ['--paper', '--voice-mark', 3],
  ['--control', '--paper', 3],
  ['--control', '--field', 3],
  ['--voice-mark', '--paper', 3],
  ['--ai', '--paper', 3],
  // A family's text shade on every ground it is printed on, and on its own wash.
  ['--moving-text', '--paper', 4.5],
  ['--moving-text', '--field', 4.5],
  ['--moving-text', '--desk', 4.5],
  ['--moving-text', '--moving-soft', 4.5],
  ['--ready-text', '--paper', 4.5],
  ['--ready-text', '--field', 4.5],
  ['--ready-text', '--desk', 4.5],
  ['--ready-text', '--ready-soft', 4.5],
  ['--unresolved-text', '--paper', 4.5],
  ['--unresolved-text', '--field', 4.5],
  ['--unresolved-text', '--desk', 4.5],
  ['--unresolved-text', '--unresolved-soft', 4.5],
  ['--closed-text', '--paper', 4.5],
  ['--closed-text', '--field', 4.5],
  ['--closed-text', '--desk', 4.5],
  ['--closed-text', '--closed-soft', 4.5],
  // Paper may sit on these marks and on no other family mark.
  ['--paper', '--moving', 4.5],
  ['--paper', '--moving-text', 4.5],
  ['--paper', '--moving-deep', 4.5],
  ['--paper', '--ready', 4.5],
  ['--paper', '--ready-text', 4.5],
  // A family's mark on paper: bars, lines and dots.
  ['--moving', '--paper', 3],
  ['--ready', '--paper', 3],
  ['--unresolved', '--paper', 3],
  ['--closed', '--paper', 3],
  // An evidence tag's resting edge is the mark, and it hovers onto the field.
  ['--unresolved', '--field', 3],
  // The verdict block: quiet text on its soft wash.
  ['--ink-2', '--ready-soft', 4.5],
  ['--ink-2', '--unresolved-soft', 4.5],
  ['--ink-2', '--closed-soft', 4.5],
  ['--ink-3', '--ready-soft', 4.5],
  ['--ink-3', '--unresolved-soft', 4.5],
  ['--ink-3', '--closed-soft', 4.5],
  // The ruler prints all three verdicts' words on whichever wash the verdict took.
  ['--unresolved-text', '--ready-soft', 4.5],
  ['--closed-text', '--ready-soft', 4.5],
  ['--ready-text', '--unresolved-soft', 4.5],
  ['--closed-text', '--unresolved-soft', 4.5],
  ['--ready-text', '--closed-soft', 4.5],
  ['--unresolved-text', '--closed-soft', 4.5],
  // A pressed evidence number: paper on the family's text shade.
  ['--paper', '--unresolved-text', 4.5],
];

export const RADII = {
  '--radius-sheet': '8px',
  '--radius-card': '4px',
  '--radius-control': '4px',
  '--radius-chip': '3px',
  '--radius-evidence': '2px',
};

export const EXPECTED_ROUTES = [
  '/login', '/candidate/join', '/privacy-notice', '/status', '/appeal',
  '/dashboard', '/roles', '/candidates', '/candidates/:id', '/interviews', '/interviews/:roundId',
  '/sessions/:sessionId', '/screening/:sessionId', '/phone-calendar', '/impact',
  '/admin', '/admin/r1', '/mission-control', '/ashby-mission-control',
  '/ashby/review/:applicationLinkId', '/mfa/*',
  // M047: the Ask Hiku chat (shown only when /api/me says hiku: true).
  '/ask-hiku', '/ask-hiku/:conversationId', '/ask-hiku/reports/:reportId/print',
  // Structured Lexy bots: the Agents page's Lexy side (shown only when /api/me says lexy_bots: true).
  '/roles/lexy', '/roles/lexy/:botId',
];

/** The only files that may print Plex Mono: a position in a recording. */
export const MONO_ALLOWED = [
  'src/components/talent/SeekableTranscript.tsx',
  'src/components/talent/ReviewScorecard.tsx',
  'src/components/talent/ReviewTape.tsx',
  'src/components/recording/CallStrip.tsx',
  'src/components/recording/ReviewCallStrip.tsx',
  'src/components/r1-review/OverviewPanel.tsx',
  'src/components/r1-review/PlayerControls.tsx',
  'src/components/r1-review/ReviewNotes.tsx',
  'src/components/r1-review/ReviewTranscript.tsx',
  // M044: the position in the recording that an integrity observation plays from.
  'src/components/r1-review/IntegrityFlagCard.tsx',
];
/** A hard-stop gradient is the only way to paint a WebKit range fill. */
export const GRADIENT_ALLOWED = ['src/components/design/Slider.tsx'];
/**
 * Google's logo is Google's colours; an exported report cannot read the app's tokens; the Meet
 * camera tile's canvas renderer draws pixels and cannot use a token (owner-approved palette,
 * 2026-12-03).
 */
export const RAW_COLOUR_ALLOWED = [
  'src/pages/LoginPage.tsx',
  // The WhatsApp logo in its own green (M052).
  'src/components/whatsapp/WhatsAppIcon.tsx',
  'src/lib/candidate-report/reportStyles.ts',
  'src/components/r1-meet-glow/glow-engine.ts',
  // The booking pages' orb (owner-approved "Same Lexy", 2026-12-07) draws canvas pixels with the
  // Meet tile's palette; the pages' own colours are CSS custom properties in r1-book-lexy.css.
  'src/components/candidate-r1/r1-book-orb-engine.ts',
  // Hiku's character on Ask Hiku (M047 R70) draws canvas pixels the same way; it reads every colour
  // from the page's tokens at start and only builds rgba() strings from them.
  'src/components/hiku/character/hiku-character-engine.ts',
];
/** The floating layers: the only selectors that may carry a shadow, per stylesheet. */
export const SHADOW_ALLOWED = {
  // The Priority assistant launcher floats over the page (fixed, bottom right): its breathing glow and its
  // hover glow (owner request, 2026-12-23). Static shadows on their own layers; only opacity and transform move.
  'src/index.css': ['.glass-modal', '.assistant-launcher__glow', '.assistant-launcher__lift'],
  'src/styles/candidate-r1.css': ['.r1-captions__jump'],
};
/** The floating layers that take `shadow-pop` as a utility: the drawer, the list, the skip link. */
export const SHADOW_POP_ALLOWED = [
  'src/components/Layout.tsx',
  'src/components/design/Combobox.tsx',
  'src/components/navigation/SkipLink.tsx',
];
/** A swatch's zero-blur ring, which needs a value from JS. */
export const INLINE_SHADOW_ALLOWED = ['src/components/talent/PipelineBar.tsx'];
/** The animations that may exist: a loading pulse and the overlays. */
export const KEYFRAMES_ALLOWED = ['skeleton-pulse', 'slide-over-in', 'dialog-in', 'combobox-in'];
/**
 * Two ambient animations, not entrance motion: the breathing glow and the count change on the Priority
 * assistant launcher (owner request, 2026-12-23: "the priority assistant pill to be more fancy and animated").
 * Each is allowed by name, in src/index.css only, on the one selector named here; its keyframes may move
 * opacity and transform only (the compositor's properties), and a `prefers-reduced-motion: reduce` block must
 * set that selector to `animation: none`. Any other new animation is still entrance motion.
 */
export const AMBIENT_MOTION = {
  'assistant-breathe': '.assistant-launcher__glow',
  'assistant-pop': '.assistant-launcher__count--pop',
};
/** The one source file that may wear the launcher's classes, and its layers that must never take a click. */
export const LAUNCHER_SOURCE = 'src/components/ta-pending-agent/PriorityAssistant.tsx';
export const LAUNCHER_LAYERS = [
  '.assistant-launcher__body',
  '.assistant-launcher__glow',
  '.assistant-launcher__lift',
  '.assistant-launcher__fill',
];
/** Where an AI verdict about a candidate is drawn. Each may use a verdict's family and no other colour. */
export const VERDICT_FILES = [
  'src/components/session/ScoreVerdict.tsx',
  'src/components/session/VerdictMark.tsx',
  'src/components/session/scorecard-read.ts',
  'src/components/talent/HeaderScore.tsx',
  'src/components/talent/HeaderRatings.tsx',
  'src/components/talent/ReviewScorecard.tsx',
  'src/components/talent/CandidateScorecard.tsx',
  'src/components/Scorecard.tsx',
  'src/components/r1-review/VerdictBlock.tsx',
  'src/components/session/RulerZones.tsx',
  'src/components/session/RoleScorecardView.tsx',
  'src/components/talent/EvidenceHoldNotice.tsx',
  'src/pages/R1InterviewsPage.tsx',
  'src/components/impact/ImpactVerdict.tsx',
];
/** The same rule, but these print ratings beside a quote, so each may use the highlighter once, on that quote. */
export const VERDICT_FILES_WITH_A_QUOTE = ['src/components/r1-review/OverviewPanel.tsx'];
export const TYPE_SCALE_PX = [12, 13, 14, 16, 20, 24, 30];
export const SKELETON_RADII = [2, 3, 4, 8];
/** Tailwind's stock scales that index.css has no token for. */
const STOCK_HUES = 'orange|yellow|lime|green|teal|cyan|sky|blue|indigo|violet|purple|fuchsia|pink|rose|slate|zinc|neutral|stone';
/** Stock scales tailwind.config.js points at the tokens, so legacy markup re-skins. */
const REPOINTED_SCALES = ['gray: neutralScale', 'emerald: accentScale', 'amber: accentScale', 'red: dangerScale'];

const stripCss = (css) => css.replace(/\/\*[\s\S]*?\*\//g, '');
const stripJs = (code) =>
  code.replace(/\/\*[\s\S]*?\*\//g, '').replace(/^\s*\/\/.*$/gm, '').replace(/\{\/\*[\s\S]*?\*\/\}/g, '');

function luminance(hex) {
  const h = hex.replace('#', '');
  const [r, g, b] = [0, 2, 4]
    .map((i) => parseInt(h.slice(i, i + 2), 16) / 255)
    .map((c) => (c <= 0.04045 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4));
  return 0.2126 * r + 0.7152 * g + 0.0722 * b;
}

export function contrast(a, b) {
  const [x, y] = [luminance(a), luminance(b)];
  return (Math.max(x, y) + 0.05) / (Math.min(x, y) + 0.05);
}

/**
 * Every shadow utility in `code` that would rest on the page. A zero-blur ring or
 * inset line is a printed edge, not an elevation, and `shadow-none` is nothing.
 */
function restingShadows(code, floating) {
  const printed = /^shadow-\[(?:inset_)?-?[\d.]+(?:px)?_-?[\d.]+(?:px)?_0(?:px)?_[^\]]+\]$/;
  const bare = /['"`][^'"`\n]*(?<![\w-])shadow(?![\w-])[^'"`\n]*['"`]/.test(code) ? ['shadow'] : [];
  return [...bare, ...[...code.matchAll(/(?<![\w-])shadow-[^\s'"`]+/g)].map(([utility]) => utility)]
    .filter((utility) => utility !== 'shadow-none' && !printed.test(utility))
    .filter((utility) => !(floating && utility === 'shadow-pop'));
}

/**
 * The body of every block in `css` whose head matches `head` (a global regex ending at the block's `{`),
 * nested braces and all. With `topLevel`, a block nested inside another (`@media print { @media ... }`) is left out.
 */
function blocksOf(css, head, { topLevel = false } = {}) {
  const found = [];
  for (const match of css.matchAll(head)) {
    const open = match.index + match[0].length - 1;
    if (topLevel) {
      const before = css.slice(0, match.index);
      if ((before.match(/\{/g) ?? []).length !== (before.match(/\}/g) ?? []).length) continue;
    }
    let depth = 0;
    for (let i = open; i < css.length; i += 1) {
      if (css[i] === '{') depth += 1;
      if (css[i] === '}') depth -= 1;
      if (depth === 0) {
        found.push(css.slice(open + 1, i));
        break;
      }
    }
  }
  return found;
}

/** `[selectors, body]` of every innermost rule in `css`. */
function rules(css) {
  return [...css.matchAll(/([^{}]+)\{([^{}]*)\}/g)].map((m) => [m[1].split(',').map((x) => x.trim()), m[2]]);
}

/** A font-size in px, or NaN when it is not a px or rem length. */
function fontPx(value) {
  const hit = /^([\d.]+)(px|rem)$/.exec(value.trim());
  if (!hit) return NaN;
  return hit[2] === 'rem' ? Number(hit[1]) * 16 : Number(hit[1]);
}

/** A token's literal value in the stylesheet, lower-cased, or null. */
function declared(css, name) {
  const hit = new RegExp(`^\\s*${name}:\\s*(#[0-9a-fA-F]{6})\\s*;`, 'm').exec(css);
  return hit ? hit[1].toLowerCase() : null;
}

/**
 * Every problem with a snapshot of the web app.
 *
 * @param {{ css: string, stylesheets: Record<string, string>, app: string,
 *           tailwind: string, main: string, packageJson: string, button: string,
 *           sources: Record<string, string> }} input
 * @returns {string[]}
 */
export function checkDesignSystem({ css, stylesheets, app, tailwind, main, packageJson, button, sources }) {
  const errors = [];
  const plainCss = stripCss(css);
  const code = Object.entries(sources).map(([rel, text]) => [rel, stripJs(text)]);
  const offenders = (pattern, allowed = []) =>
    code.filter(([rel, text]) => pattern.test(text) && !allowed.includes(rel)).map(([rel]) => rel);

  // ── Palette anchors ───────────────────────────────────────────────────
  for (const [name, hex] of Object.entries(TOKENS)) {
    const value = declared(css, name);
    if (value !== hex) errors.push(`palette anchor ${name} should be ${hex}, found ${value ?? 'nothing'}`);
  }

  // ── No alternate dark surface ─────────────────────────────────────────
  for (const [rel, text] of Object.entries(stylesheets)) {
    if (/\.dark\b/.test(stripCss(text))) errors.push(`${rel} defines an alternate dark rule`);
  }
  if (/darkMode/.test(tailwind)) errors.push('tailwind.config.js keeps a dark-mode strategy');
  const darkUsers = offenders(/\bdark:/);
  if (darkUsers.length) errors.push(`dark: utilities in ${darkUsers.join(', ')}`);
  if (!/color-scheme:\s*light/.test(plainCss)) errors.push('index.css no longer pins color-scheme: light');

  // ── Routed surfaces ───────────────────────────────────────────────────
  const missingRoutes = EXPECTED_ROUTES.filter((route) => !app.includes(`path="${route}"`));
  if (missingRoutes.length) errors.push(`expected routed surfaces are missing: ${missingRoutes.join(', ')}`);

  // ── Contrast, computed from the declared tokens ───────────────────────
  for (const [fg, bg, minimum] of CONTRAST_PAIRS) {
    const [a, b] = [declared(css, fg), declared(css, bg)];
    if (!a || !b) continue; // already reported as a palette anchor
    const ratio = Number(contrast(a, b).toFixed(2));
    if (ratio < minimum) errors.push(`${fg} on ${bg} is ${ratio}:1, needs ${minimum}:1`);
  }

  // ── One voice ─────────────────────────────────────────────────────────
  for (const name of ['--voice', '--voice-mark']) {
    const count = (plainCss.match(new RegExp(`${name}:\\s`, 'g')) ?? []).length;
    if (count !== 1) errors.push(`${name} must be declared exactly once, found ${count}`);
  }
  const hue = /#9c563f|#d97757/i;
  const restated = [
    ...Object.entries(stylesheets).filter(([rel, text]) => rel !== 'src/index.css' && hue.test(text)).map(([rel]) => rel),
    ...Object.entries(sources).filter(([, text]) => hue.test(text)).map(([rel]) => rel),
  ];
  if (restated.length) errors.push(`the voice hue is restated in ${restated.join(', ')}`);
  if (/voice/.test(stripJs(button))) errors.push('Button.tsx uses the voice hue, which is never a button');

  // ── Raw colour ────────────────────────────────────────────────────────
  const rawInSource = offenders(/#[0-9a-fA-F]{3,8}\b|\b(?:rgb|hsl)a?\(/, RAW_COLOUR_ALLOWED);
  if (rawInSource.length) errors.push(`raw colours in ${rawInSource.join(', ')}`);
  for (const [rel, text] of Object.entries(stylesheets)) {
    if (rel !== 'src/index.css' && /#[0-9a-fA-F]{3,8}\b/.test(stripCss(text))) errors.push(`raw colours in ${rel}`);
  }
  const stockHues = offenders(
    new RegExp(`\\b(?:bg|text|border|ring|fill|stroke|from|to|via|divide|outline|decoration|accent|caret|placeholder|shadow)-(?:${STOCK_HUES})-\\d`),
  );
  if (stockHues.length) errors.push(`stock hue utilities in ${stockHues.join(', ')}`);
  // Tailwind's colour map has `error`, not `danger`, so these compile to nothing: a
  // fault written with one silently prints in whatever ink it inherits.
  const noSuchColour = offenders(/(?<![\w-])(?:bg|text|border|ring|fill|stroke|outline|decoration)-danger(?![\w-])/);
  if (noSuchColour.length) errors.push(`-danger utilities compile to nothing, use -error or -error-text, in ${noSuchColour.join(', ')}`);
  for (const scale of REPOINTED_SCALES) {
    if (!tailwind.includes(scale)) errors.push(`tailwind.config.js no longer re-points the stock scale ${scale.split(':')[0]}`);
  }

  // ── A verdict takes its family, and no other colour ───────────────────
  // Crimson is a fault on our side and orange the candidate's voice, and a verdict is
  // neither. Nothing about one is underway, so `moving` is out too.
  const misused = /\b(?:bg|text|border|ring|fill|stroke|outline|decoration)-(?:error|danger|red-\d|voice|wash|moving)|var\(--(?:danger|error|voice|wash|moving)|tone:\s*'(?:danger|info|moving)'|tone=["{']+(?:danger|info|moving)/;
  const verdicts = [
    ...VERDICT_FILES.filter((rel) => misused.test(stripJs(sources[rel] ?? ''))),
    // Only the first `bg-wash` is forgiven, so a second one still fails.
    ...VERDICT_FILES_WITH_A_QUOTE.filter((rel) => misused.test(stripJs(sources[rel] ?? '').replace(/(?<![\w-])bg-wash(?![\w-])/, ''))),
  ];
  if (verdicts.length) errors.push(`a verdict takes a colour outside its family in ${verdicts.join(', ')}`);
  const tones = stripJs(sources['src/components/design/tones.ts'] ?? '');
  for (const [value, family] of [['advance', 'ready'], ['hold', 'unresolved'], ['reject', 'closed']]) {
    if (!tones.includes(`${value}: '${family}'`)) errors.push(`the verdict ${value} should be the ${family} family`);
  }
  if (!tones.includes("position >= 0.75 ? 'ready' : position >= 0.5 ? 'unresolved' : 'closed'")) {
    errors.push('a rating should be ready from 0.75 of its scale, unresolved from 0.5, closed below');
  }
  for (const rel of [
    'src/components/session/VerdictMark.tsx',
    'src/components/session/ScoreVerdict.tsx',
    'src/components/talent/HeaderScore.tsx',
    'src/components/talent/ReviewScorecard.tsx',
    'src/components/talent/CandidateScorecard.tsx',
  ]) {
    if (!/\bverdictFamily\(/.test(stripJs(sources[rel] ?? ''))) errors.push(`${rel} no longer prints the verdict's family`);
  }
  // A held card has no hue, so the notice that says it is held has none either.
  const heldNotice = stripJs(sources['src/components/talent/EvidenceHoldNotice.tsx'] ?? '');
  if (/\b(?:bg|text|border|ring|fill|stroke|outline|decoration)-(?:ready|unresolved|closed|success|warning)|var\(--(?:ready|unresolved|closed|success|warning)/.test(heldNotice)) {
    errors.push("a held card's notice takes a family in src/components/talent/EvidenceHoldNotice.tsx");
  }

  // ── Surfaces ──────────────────────────────────────────────────────────
  for (const [rel, text] of Object.entries(stylesheets)) {
    const plain = stripCss(text);
    if (/backdrop-filter|\bfilter:\s*blur/.test(plain)) errors.push(`${rel} uses a blur`);
    if (/(?:radial|linear|conic)-gradient\(/.test(plain)) errors.push(`${rel} paints a gradient`);
    if (/position:\s*fixed/.test(plain)) errors.push(`${rel} has a fixed-position ground`);
  }
  const blurred = offenders(/backdrop-blur|backdrop-filter|bg-gradient/);
  if (blurred.length) errors.push(`blur or gradient utilities in ${blurred.join(', ')}`);
  const gradients = offenders(/(?:radial|linear|conic)-gradient\(/, GRADIENT_ALLOWED);
  if (gradients.length) errors.push(`gradients in ${gradients.join(', ')}`);
  for (const [rel, text] of Object.entries(stylesheets)) {
    const shadowed = [...stripCss(text).matchAll(/([^{}]+)\{[^{}]*box-shadow:(?!\s*none)[^{}]*\}/g)].map((m) => m[1].trim());
    const allowed = SHADOW_ALLOWED[rel] ?? [];
    if (shadowed.join() !== allowed.join()) {
      errors.push(`only floating layers may carry a shadow in ${rel}, found: ${shadowed.join(', ') || 'none'}`);
    }
    if (/drop-shadow\(/.test(stripCss(text))) errors.push(`${rel} uses a drop shadow`);
  }
  for (const [rel, text] of code) {
    const resting = restingShadows(text, SHADOW_POP_ALLOWED.includes(rel));
    if (resting.length) errors.push(`resting shadow utilities in ${rel}: ${[...new Set(resting)].join(', ')}`);
  }
  const dropped = offenders(/\bdrop-shadow\b/);
  if (dropped.length) errors.push(`resting shadow utilities in ${dropped.join(', ')}`);
  const inlineShadows = offenders(/\bboxShadow\s*:/, INLINE_SHADOW_ALLOWED);
  if (inlineShadows.length) errors.push(`inline shadows in ${inlineShadows.join(', ')}`);

  // ── Radii ─────────────────────────────────────────────────────────────
  for (const [name, value] of Object.entries(RADII)) {
    if (!new RegExp(`${name}:\\s*${value};`).test(plainCss)) errors.push(`${name} should be ${value}`);
  }
  const arbitraryRadii = offenders(/rounded-\[\d/);
  if (arbitraryRadii.length) errors.push(`arbitrary radii in ${arbitraryRadii.join(', ')}`);
  for (const [rel, text] of Object.entries(stylesheets)) {
    const off = [...stripCss(text).matchAll(/border(?:-[a-z]+)*-radius:\s*([^;}]+)/g)]
      .map((m) => m[1].trim())
      .filter((value) => !/^var\(--radius-(?:sheet|card|control|chip|evidence)\)$/.test(value) && !['50%', '0'].includes(value));
    if (off.length) errors.push(`${rel} has radii off the scale: ${[...new Set(off)].join(', ')}`);
  }
  const roundSkeletons = code
    .filter(([, text]) => [...text.matchAll(/\bradius=\{(\d+)\}/g)].some((m) => !SKELETON_RADII.includes(Number(m[1]))))
    .map(([rel]) => rel);
  if (roundSkeletons.length) errors.push(`radii off the scale in ${roundSkeletons.join(', ')}`);

  // ── Motion ────────────────────────────────────────────────────────────
  const reveals = offenders(
    /RevealGroup|RevealItem|PageTransition\b(?!Event)|RollingNumber|useCountUp|fade-up|rows-reveal|glass-interactive|ChartReveal|layoutId/,
  );
  if (reveals.length) errors.push(`entrance, reveal or count-up motion in ${reveals.join(', ')}`);
  const animated = offenders(/\banimate-(?!spin\b|ping\b|none\b)[a-z]/);
  if (animated.length) errors.push(`entrance motion utilities in ${animated.join(', ')}`);
  for (const [rel, text] of Object.entries(stylesheets)) {
    const plain = stripCss(text);
    const allowed = rel === 'src/index.css' ? [...KEYFRAMES_ALLOWED, ...Object.keys(AMBIENT_MOTION)] : [];
    const off = [
      ...[...plain.matchAll(/@keyframes\s+([\w-]+)/g)].map((m) => m[1]),
      ...[...plain.matchAll(/\banimation(?:-name)?:\s*([\w-]+)/g)].map((m) => m[1]),
    ].filter((name) => name !== 'none' && !allowed.includes(name));
    if (off.length) errors.push(`${rel} declares entrance motion: ${[...new Set(off)].join(', ')}`);
  }
  // Only a top-level reduced-motion block counts: one nested in another query (`@media print`) does not apply always.
  const reduced = blocksOf(plainCss, /@media \(prefers-reduced-motion: reduce\)\s*\{/g, { topLevel: true }).flatMap(rules);
  for (const [name, selector] of Object.entries(AMBIENT_MOTION)) {
    const users = rules(plainCss)
      .filter(([, body]) => new RegExp(`\\banimation(?:-name)?\\s*:\\s*${name}\\b`).test(body))
      .flatMap(([selectors]) => selectors);
    if (users.some((user) => user !== selector)) {
      errors.push(`${name} may run on ${selector} only, found on ${[...new Set(users)].join(', ')}`);
    }
    // Exactly one keyframes block of the name (the browser uses the last one), on opacity and transform only.
    const frames = blocksOf(plainCss, new RegExp(`@keyframes\\s+${name}\\s*\\{`, 'g'));
    if (frames.length !== 1) errors.push(`${name} needs exactly one @keyframes block, found ${frames.length}`);
    const moved = frames.flatMap((body) => [...body.matchAll(/([\w-]+)\s*:/g)].map((m) => m[1]));
    const offCompositor = moved.filter((property) => property !== 'opacity' && property !== 'transform');
    if (offCompositor.length) {
      errors.push(`${name} must move opacity and transform only, found ${[...new Set(offCompositor)].join(', ')}`);
    }
    // No `!important` on its animation, which would outrank the reduced-motion rule.
    const forced = rules(plainCss).filter(
      ([selectors, body]) => selectors.includes(selector) && /\banimation(?:-name)?\s*:[^;}]*!important/.test(body),
    );
    if (forced.length) errors.push(`${selector} may not set its animation with !important`);
    const stopped = reduced.some(([selectors, body]) => selectors.includes(selector) && /\banimation\s*:\s*none\s*(?:;|$)/.test(body.trim()));
    if (users.length && !stopped) errors.push(`${name} keeps running under reduced motion: ${selector} needs animation: none`);
  }
  // The launcher's motion lives in index.css only: never by name in source (an arbitrary `animate-[...]` or
  // `[animation:...]` utility, an inline style), and its class names belong to the launcher alone.
  const namedInSource = offenders(new RegExp(`\\b(?:${Object.keys(AMBIENT_MOTION).join('|')})\\b|animate-\\[assistant-|\\[animation(?:-name)?:\\s*assistant-|\\banimation(?:Name)?\\s*:\\s*['"\`]\\s*assistant-`));
  if (namedInSource.length) errors.push(`the launcher's motion is named in source, not index.css: ${namedInSource.join(', ')}`);
  const borrowed = offenders(/assistant-launcher__/, [LAUNCHER_SOURCE]);
  if (borrowed.length) errors.push(`the launcher's classes are used outside ${LAUNCHER_SOURCE}: ${borrowed.join(', ')}`);
  // Its decorative layers never take a click: only the button's own box is the target.
  for (const layer of LAUNCHER_LAYERS) {
    const own = rules(plainCss).filter(([selectors]) => selectors.includes(layer));
    if (!own.some(([, body]) => /\bpointer-events\s*:\s*none\b/.test(body))) errors.push(`${layer} must set pointer-events: none`);
  }
  const motionUsers = offenders(/from ['"]motion/);
  if (motionUsers.length) errors.push(`the motion library is imported by ${motionUsers.join(', ')}`);
  if (/"motion":/.test(packageJson)) errors.push('package.json still depends on motion');
  for (const [selector, keyframes, duration] of [
    ['dialog-panel', 'dialog-in', '160ms'],
    ['slide-over-panel', 'slide-over-in', '220ms'],
    ['combobox-panel', 'combobox-in', '140ms'],
    ['disclosure-body', 'combobox-in', '180ms'],
  ]) {
    if (!new RegExp(`\\.${selector} \\{\\s*animation: ${keyframes} ${duration}`).test(plainCss)) {
      errors.push(`overlay motion .${selector} should stay ${duration}`);
    }
  }
  if (!button.includes('active:scale-[0.97]')) errors.push('press feedback should stay at 0.97');
  if (!button.includes('motion-reduce:active:scale-100')) errors.push('press feedback ignores reduced motion');
  if (!/@media \(prefers-reduced-motion: reduce\)/.test(plainCss)) errors.push('index.css lost the reduced-motion rule');
  const chartTheme = stripJs(sources['src/components/charts/theme.ts'] ?? '');
  if (!/animation:\s*false/.test(chartTheme)) errors.push('charts must not animate in');

  // ── Shell ─────────────────────────────────────────────────────────────
  const focus = /:focus-visible \{([^}]*)\}/.exec(plainCss);
  if (!focus || !/outline: 2px solid var\(--ink\)/.test(focus[1])) errors.push('the focus ring should be 2px ink');
  if (!plainCss.includes('@media (forced-colors: active)')) errors.push('index.css lost the forced-colours rule');
  if (!(sources['src/components/navigation/SkipLink.tsx'] ?? '').includes('#main-content')) {
    errors.push('the skip link lost its target');
  }
  const brand = stripJs(sources['src/components/navigation/Brand.tsx'] ?? '');
  // The letters take the text colour (readable in every theme), the bolt is terracotta, one accessible name.
  const letters = brand.split('fill="currentColor"').length - 1;
  if (letters !== 2 || !brand.includes('fill-voice-mark') || !brand.includes('aria-label="HIKU"') || /invert/.test(brand)) {
    errors.push('the HIKU logo must keep its letters in the text colour and its bolt in terracotta');
  }

  // ── Type ──────────────────────────────────────────────────────────────
  if (!main.includes("'@fontsource-variable/ibm-plex-sans/wdth.css'")) errors.push('main.tsx must import the width axis');
  if (/fonts\.(?:googleapis|gstatic)\.com/.test(main + css)) errors.push('fonts must stay self-hosted (CSP font-src self)');
  if (!/\.form-label \{[^}]*font-stretch: 87\.5%/.test(plainCss)) errors.push('.form-label should be set at 87.5% width');
  for (const [rel, text] of Object.entries(stylesheets)) {
    const plain = stripCss(text);
    const weights = [...plain.matchAll(/font-weight:\s*(\d+)/g)].map((m) => Number(m[1]));
    const offWeights = weights.filter((weight) => ![400, 500, 600].includes(weight));
    if (offWeights.length) errors.push(`${rel} uses weights ${[...new Set(offWeights)].join(', ')}`);
    if (/text-transform:\s*uppercase/.test(plain)) errors.push(`${rel} uppercases text`);
    const offSizes = [...plain.matchAll(/font-size:\s*([^;}]+)/g)]
      .map((m) => m[1].trim())
      .filter((value) => value !== 'inherit' && !TYPE_SCALE_PX.includes(fontPx(value)));
    if (offSizes.length) errors.push(`${rel} has sizes off the type scale: ${[...new Set(offSizes)].join(', ')}`);
  }
  const offScale = offenders(/\btext-\[\d/);
  if (offScale.length) errors.push(`arbitrary text sizes in ${offScale.join(', ')}`);
  const oversized = code
    .filter(
      ([, text]) =>
        /\btext-[4-9]xl\b/.test(text) ||
        [...text.matchAll(/\bfontSize:\s*(\d+)/g)].some((m) => !TYPE_SCALE_PX.includes(Number(m[1]))),
    )
    .map(([rel]) => rel);
  if (oversized.length) errors.push(`sizes off the type scale in ${oversized.join(', ')}`);
  const heavy = offenders(/\bfont-(?:bold|extrabold|black|light|thin)\b/);
  if (heavy.length) errors.push(`weights off the scale in ${heavy.join(', ')}`);
  const tracked = offenders(/tracking-tight|tracking-\[-/);
  if (tracked.length) errors.push(`negative tracking below 24px in ${tracked.join(', ')}`);
  const open = offenders(/\btracking-(?:wide|wider|widest|\[\.|\[\d)/);
  if (open.length) errors.push(`open tracking in ${open.join(', ')}`);
  const shouting = offenders(/(?<![\w-])uppercase(?![\w-])/);
  if (shouting.length) errors.push(`uppercase utilities in ${shouting.join(', ')}`);
  const mono = offenders(/\bfont-mono\b/, MONO_ALLOWED);
  if (mono.length) errors.push(`Plex Mono outside a recording position in ${mono.join(', ')}`);

  return errors;
}

/** Read the snapshot `checkDesignSystem` needs from a repository checkout. */
export function readSnapshot(root) {
  const web = resolve(root, 'app/web');
  const text = (rel) => readFileSync(resolve(web, rel), 'utf8').replace(/\r\n/g, '\n');
  const stylesheets = Object.fromEntries(
    [
      'src/index.css',
      'src/styles/candidate-palette.css',
      'src/styles/candidate-experience.css',
      'src/styles/candidate-r1.css',
    ].map((rel) => [rel, text(rel)]),
  );
  const sources = Object.fromEntries(
    readdirSync(resolve(web, 'src'), { recursive: true, encoding: 'utf8' })
      .map((rel) => `src/${rel.replace(/\\/g, '/')}`)
      .filter((rel) => /\.(ts|tsx)$/.test(rel))
      .filter((rel) => !rel.includes('__tests__/') && !/\.test\.tsx?$/.test(rel))
      .map((rel) => [rel, text(rel)]),
  );
  return {
    css: stylesheets['src/index.css'],
    stylesheets,
    app: text('src/App.tsx'),
    tailwind: text('tailwind.config.js'),
    main: text('src/main.tsx'),
    packageJson: text('package.json'),
    button: text('src/components/design/Button.tsx'),
    sources,
  };
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const root = process.cwd();
  const errors = checkDesignSystem(readSnapshot(root));
  if (errors.length) {
    for (const error of errors) console.error(error);
    process.exit(1);
  }

  const refs = process.argv.slice(2);
  const absentRefs = refs.filter((path) => !existsSync(resolve(path)));
  if (absentRefs.length) {
    console.error(`visual reference files not found: ${absentRefs.join(', ')}`);
    process.exit(1);
  }

  console.log(
    `Logsheet design validation passed: ${Object.keys(TOKENS).length} palette anchors, ` +
      `${CONTRAST_PAIRS.length} contrast pairs, ${EXPECTED_ROUTES.length} routed surfaces`,
  );
  if (refs.length) console.log(`visual references present: ${refs.length}`);
}
