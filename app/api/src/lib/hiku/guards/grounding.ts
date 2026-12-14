/**
 * Ask Hiku: the grounding check (design 6.3). Pure functions, no I/O, no model call.
 *
 * Every numeral in a reply (`say` and each `ask`) must match an ALLOWED number, or the reply is
 * repaired once and then has the number replaced by "(not in the data)" plus a fixed notice (the
 * engine does that; this file finds the numbers and decides).
 *
 * Reading numerals (hostile formats included). The text is first mapped, character by character
 * (positions kept, so a replacement cuts the original text exactly):
 *   - every Unicode decimal digit (\p{Nd}: fullwidth, Arabic-Indic, Devanagari, …) -> its ASCII digit;
 *   - fullwidth punctuation (NFKC of one character to one character) -> ASCII; U+2212 and the
 *     other minus / hyphen signs -> '-'; no-break and thin spaces -> ' ';
 *   - markup characters (`*`, `_`, backtick, `~`) and invisible characters are dropped, so a number
 *     split by bold markers ("6**1**%") is read whole ("61%");
 *   - superscripts and fractions are NOT digits (No / NFKC to several characters): "10²" is "10".
 * A numeral is: an optional minus (only when not glued to a letter or digit, so "10-12" is a range of
 * 10 and 12), an integer with optional thousands separators (Western 1,234,567 or Indian 1,23,456;
 * any other comma separates numbers), an optional decimal part, an optional "%" / "percent".
 *
 * Exempt (never checked), design 6.3: numbers written in words (not numerals); bare integers 0-10
 * (no sign, separator, decimals or percent); list markers at the start of a line; ordinals and
 * positions ("question 3", "step 2", "#4", "3rd"); dates and times (ISO dates and date-times,
 * "14 Dec", "Dec 14", "Dec 2026", "14/12", "14/12/2026", years 2000-2100, HH:MM, "9 am", "21:00 IST");
 * durations shown in a server-built card of this turn (passed in as exact phrases). Also exempt:
 * numbers glued to a preceding letter (names such as R1, Q3, M047, v2) and UUIDs / `cand:` references.
 *
 * Matching (design 6.3): equal after normalisation (separators removed; `%` <-> ratio x100), where a
 * stated number may be a rounding of a source number: rounding the source to the stated number of
 * decimals gives the stated value (0.6127 -> "61%", "61.3%"). Sign is presentation ("down 12%" and
 * "-12%" state the same magnitude), so magnitudes are compared. No other arithmetic.
 */

import { HIKU_GUARD_TEXT } from '../messages.js';

/** What a tool needs to ask (calc.compute operands). */
export interface HikuGroundingView {
  isAllowed(value: number): boolean;
}

export interface HikuNumeral {
  /** Span in the ORIGINAL text (end exclusive), markup inside included. */
  start: number;
  end: number;
  raw: string;
  /** Magnitude, separators removed (always >= 0). */
  value: number;
  decimals: number;
  percent: boolean;
  negative: boolean;
  /** True when the number had thousands separators. */
  grouped: boolean;
}

interface Mapped {
  /** The normalised text, one char per kept source char. */
  norm: string;
  /** Original start index of each norm char. */
  from: number[];
  /** Original end index (exclusive) of each norm char. */
  to: number[];
}

const MARKUP = new Set(['*', '_', '`', '~']);
const MINUS = new Set(['−', '﹣', '－', '‐', '‑']);
const SPACES = /[      　]/;
const INVISIBLE = /[​-‏‪-‮⁠-⁤⁦-⁩﻿­؜]/;
const ND = /\p{Nd}/u;
const NO = /\p{No}/u;
const LETTER = /\p{L}/u;

/** The value of a Unicode decimal digit: its distance from the start of its run of ten. */
function digitValue(ch: string): number {
  let cp = ch.codePointAt(0) as number;
  let steps = 0;
  while (steps < 60 && ND.test(String.fromCodePoint(cp - 1))) {
    cp -= 1;
    steps += 1;
  }
  return steps % 10;
}

function mapText(text: string): Mapped {
  let norm = '';
  const from: number[] = [];
  const to: number[] = [];
  let i = 0;
  for (const ch of text) {
    const start = i;
    i += ch.length;
    let out: string | null = ch;
    if (ND.test(ch)) out = ch >= '0' && ch <= '9' ? ch : String(digitValue(ch));
    else if (MARKUP.has(ch) || INVISIBLE.test(ch)) out = null;
    else if (MINUS.has(ch)) out = '-';
    else if (SPACES.test(ch)) out = ' ';
    else if (NO.test(ch)) out = ch;
    else if (ch.length === 1 && ch.charCodeAt(0) > 0x7f) {
      const k = ch.normalize('NFKC');
      out = k.length === 1 ? k : ch;
    }
    if (out === null) continue;
    for (const unit of out) {
      norm += unit;
      from.push(start);
      to.push(i);
    }
  }
  return { norm, from, to };
}

// ── exempt regions (on the normalised text) ──────────────────────────────

const MONTHS_CI = '(?:jan(?:uary)?|feb(?:ruary)?|mar(?:ch)?|apr(?:il)?|june?|july?|aug(?:ust)?|sep(?:t(?:ember)?)?|oct(?:ober)?|nov(?:ember)?|dec(?:ember)?)';
const EXEMPT_PATTERNS: RegExp[] = [
  // UUIDs and candidate references.
  /\b[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\b/gi,
  /\bcand:[0-9A-Za-z-]{1,64}/g,
  // ISO dates and date-times.
  /\b\d{4}-\d{2}-\d{2}(?:[T ]\d{2}:\d{2}(?::\d{2}(?:\.\d{1,6})?)?(?:Z|[+-]\d{2}:?\d{2})?)?(?!\d)/g,
  // Times: HH:MM(:SS) with optional am/pm and IST; "9 am"; "9 IST".
  /\b\d{1,2}:\d{2}(?::\d{2})?(?:\s?(?:am|pm|a\.m\.|p\.m\.))?(?:\s?IST)?(?!\d)/gi,
  /\b\d{1,2}\s?(?:am|pm|a\.m\.|p\.m\.)(?![a-z])/gi,
  /\b\d{1,2}\s?IST\b/g,
  // Slash dates: 14/12, 14/12/2026.
  /\b\d{1,2}\/\d{1,2}(?:\/\d{2,4})?(?![\d/])/g,
  // Month-name dates: "14 Dec", "14th of December 2026", "Dec 14", "December 14, 2026", "Dec 2026".
  new RegExp(`\\b\\d{1,2}(?:st|nd|rd|th)?\\s+(?:of\\s+)?${MONTHS_CI}\\b\\.?(?:,?\\s+\\d{4})?`, 'gi'),
  new RegExp(`\\b${MONTHS_CI}\\.?\\s+\\d{1,2}(?:st|nd|rd|th)?\\b(?:,?\\s+\\d{4})?`, 'gi'),
  new RegExp(`\\b${MONTHS_CI}\\.?\\s+\\d{4}\\b`, 'gi'),
  /\b\d{1,2}(?:st|nd|rd|th)?\s+(?:of\s+)?May\b(?:,?\s+\d{4})?/g,
  /\bMay\s+\d{1,2}(?:st|nd|rd|th)?\b(?:,?\s+\d{4})?/g,
  // List markers at the start of a line.
  /^[ \t]*\d{1,3}[.)](?=\s)/gm,
  // Positions: "question 3", "step 2", "Q 3", "#4", "no. 5".
  /\b(?:questions?|q|steps?|parts?|items?|lines?|rows?|options?|stages?|rounds?|pages?|slides?|sections?|number|no\.)\s*#?\s*\d+(?:\s*(?:and|or|to|,|-|–)\s*\d+)*(?!\d|,\d{3}|\.\d)/gi,
  /#\s?\d+/g,
];

function exemptMask(norm: string, phrases: readonly string[]): Uint8Array {
  const mask = new Uint8Array(norm.length);
  const mark = (start: number, end: number) => {
    for (let k = start; k < end && k < mask.length; k += 1) mask[k] = 1;
  };
  for (const re of EXEMPT_PATTERNS) {
    re.lastIndex = 0;
    for (const m of norm.matchAll(re)) mark(m.index ?? 0, (m.index ?? 0) + m[0].length);
  }
  const lower = norm.toLowerCase();
  for (const phrase of phrases) {
    const p = mapText(phrase).norm.toLowerCase().trim();
    if (p.length < 2) continue;
    let at = lower.indexOf(p);
    while (at !== -1) {
      // Whole phrase only: "6 min 12 s" does not exempt the "6 min 12 s" inside "16 min 12 s".
      const before = lower[at - 1];
      const after = lower[at + p.length];
      if ((before === undefined || !/[\p{L}\p{N}]/u.test(before)) && (after === undefined || !/[\p{L}\p{N}]/u.test(after))) {
        mark(at, at + p.length);
      }
      at = lower.indexOf(p, at + 1);
    }
  }
  return mask;
}

// ── scanning ─────────────────────────────────────────────────────────────

const INT_RE = /\d{1,3}(?:,\d{3})+(?!\d)|\d{1,2}(?:,\d{2})+,\d{3}(?!\d)|\d+/y;
const DEC_RE = /\.\d+/y;
const PCT_RE = /\s?(?:%|percent\b|per cent\b)/iy;
const ORDINAL_RE = /(?:st|nd|rd|th)(?![\p{L}\p{N}])/uy;

interface Scanned extends HikuNumeral {
  /** Norm index of the first digit. */
  normStart: number;
  /** A name such as R1 or M047 (digits glued to a preceding letter). */
  glued: boolean;
  ordinal: boolean;
}

function isDigit(ch: string | undefined): boolean {
  return ch !== undefined && ch >= '0' && ch <= '9';
}

function scan(mapped: Mapped, text: string): Scanned[] {
  const { norm } = mapped;
  const out: Scanned[] = [];
  let i = 0;
  while (i < norm.length) {
    const ch = norm[i];
    const leadingDot = ch === '.' && isDigit(norm[i + 1]) && !isDigit(norm[i - 1]);
    if (!isDigit(ch) && !leadingDot) {
      i += 1;
      continue;
    }
    const prev = norm[i - 1];
    if (!leadingDot && prev !== undefined && LETTER.test(prev)) {
      // A name (R1, Q3, M047, v2, covid19): consume the whole word, never checked.
      let j = i;
      while (j < norm.length && /[\p{L}\p{N}]/u.test(norm[j])) j += 1;
      out.push({ ...emptyNumeral(mapped, text, i, j), normStart: i, glued: true, ordinal: false });
      i = j;
      continue;
    }
    let j = i;
    let intPart = '0';
    let grouped = false;
    if (!leadingDot) {
      INT_RE.lastIndex = i;
      const m = INT_RE.exec(norm);
      intPart = (m as RegExpExecArray)[0];
      grouped = intPart.includes(',');
      j = i + intPart.length;
    }
    let decPart = '';
    DEC_RE.lastIndex = j;
    const d = DEC_RE.exec(norm);
    if (d) {
      decPart = d[0].slice(1);
      j += d[0].length;
    }
    let percent = false;
    PCT_RE.lastIndex = j;
    const p = PCT_RE.exec(norm);
    if (p) {
      percent = true;
      j += p[0].length;
    }
    let ordinal = false;
    if (!percent && decPart === '') {
      ORDINAL_RE.lastIndex = j;
      if (ORDINAL_RE.exec(norm)) ordinal = true;
    }
    let start = i;
    let negative = false;
    if (norm[i - 1] === '-' && (i - 2 < 0 || !/[\p{L}\p{N}]/u.test(norm[i - 2]))) {
      negative = true;
      start = i - 1;
    }
    const value = Number(`${intPart.replace(/,/g, '')}${decPart ? `.${decPart}` : ''}`);
    const origStart = mapped.from[start];
    const origEnd = mapped.to[j - 1];
    out.push({
      start: origStart,
      end: origEnd,
      raw: text.slice(origStart, origEnd),
      value: Number.isFinite(value) ? value : Number.NaN,
      decimals: decPart.length,
      percent,
      negative,
      grouped,
      normStart: i,
      glued: false,
      ordinal,
    });
    i = j;
  }
  return out;
}

function emptyNumeral(mapped: Mapped, text: string, i: number, j: number): HikuNumeral {
  const start = mapped.from[i];
  const end = mapped.to[j - 1];
  return { start, end, raw: text.slice(start, end), value: Number.NaN, decimals: 0, percent: false, negative: false, grouped: false };
}

/** Every numeral of `text` that the check must look at (the exemptions above removed). */
export function checkedNumerals(text: string, exemptPhrases: readonly string[] = []): HikuNumeral[] {
  if (typeof text !== 'string' || text === '') return [];
  const mapped = mapText(text);
  const mask = exemptMask(mapped.norm, exemptPhrases);
  const result: HikuNumeral[] = [];
  for (const n of scan(mapped, text)) {
    if (n.glued || n.ordinal || !Number.isFinite(n.value)) continue;
    if (mask[n.normStart] === 1) continue;
    const bare = !n.negative && !n.percent && !n.grouped && n.decimals === 0 && Number.isInteger(n.value);
    if (bare && n.value >= 0 && n.value <= 10) continue;
    if (bare && n.value >= 2000 && n.value <= 2100 && /^\d{4}$/.test(n.raw)) continue;
    const { normStart: _s, glued: _g, ordinal: _o, ...numeral } = n;
    result.push(numeral);
  }
  return result;
}

/** Every numeral of a source text (no exemptions: a source may supply any number). */
export function sourceNumerals(text: string): HikuNumeral[] {
  if (typeof text !== 'string' || text === '') return [];
  return scan(mapText(text), text).filter((n) => !n.glued && Number.isFinite(n.value)).map(({ normStart: _s, glued: _g, ordinal: _o, ...n }) => n);
}

// ── the allowed set ──────────────────────────────────────────────────────

interface SourceValue {
  value: number;
  percent: boolean;
}

/** At most this many distinct source values are kept (more only makes the check stricter). */
const MAX_SOURCES = 50_000;
const MAX_DEPTH = 24;

function roundTo(x: number, decimals: number): number {
  const f = 10 ** decimals;
  return Math.round(x * f + (x >= 0 ? 1e-9 : -1e-9)) / f;
}

function decimalsOf(n: number): number {
  const s = String(n);
  if (s.includes('e')) {
    const fixed = n.toFixed(10).replace(/0+$/, '');
    const dot = fixed.indexOf('.');
    return dot === -1 ? 0 : fixed.length - dot - 1;
  }
  const dot = s.indexOf('.');
  return dot === -1 ? 0 : s.length - dot - 1;
}

/**
 * The numbers a reply may state (design 6.3 allowed sources), assembled by the engine from this
 * chat's successful tool result summaries and stored report data of the last 7 days, the user's
 * messages, this step's `<hiku_context>` and calculator results.
 */
export class HikuAllowedNumbers implements HikuGroundingView {
  private readonly values: SourceValue[] = [];
  private readonly seen = new Set<string>();

  get size(): number {
    return this.values.length;
  }

  addNumber(value: number, percent = false): void {
    if (typeof value !== 'number' || !Number.isFinite(value) || this.values.length >= MAX_SOURCES) return;
    const v = Math.abs(value);
    const key = `${v}|${percent ? 1 : 0}`;
    if (this.seen.has(key)) return;
    this.seen.add(key);
    this.values.push({ value: v, percent });
  }

  addText(text: string): void {
    for (const n of sourceNumerals(text)) this.addNumber(n.value, n.percent);
  }

  /** Numbers anywhere in a JSON value: numbers themselves, numerals inside strings. */
  addJson(value: unknown, depth = 0): void {
    if (depth > MAX_DEPTH || this.values.length >= MAX_SOURCES) return;
    if (typeof value === 'number') this.addNumber(value);
    else if (typeof value === 'string') this.addText(value);
    else if (Array.isArray(value)) for (const v of value) this.addJson(v, depth + 1);
    else if (value && typeof value === 'object') for (const v of Object.values(value)) this.addJson(v, depth + 1);
  }

  /** Whether a stated numeral matches a source (design 6.3 matching rule). */
  matches(n: Pick<HikuNumeral, 'value' | 'decimals' | 'percent'>): boolean {
    const stated = Math.abs(n.value);
    if (!Number.isFinite(stated)) return false;
    const d = Math.max(0, Math.min(10, n.decimals));
    const tolerance = 1e-9 * Math.max(1, stated);
    for (const s of this.values) {
      if (Math.abs(roundTo(s.value, d) - stated) <= tolerance) return true;
      if (n.percent && !s.percent && Math.abs(roundTo(s.value * 100, d) - stated) <= tolerance) return true;
      if (!n.percent && s.percent && Math.abs(roundTo(s.value / 100, d) - stated) <= tolerance) return true;
    }
    return false;
  }

  /** A plain number (a calculator operand) is allowed when it matches a source exactly as written. */
  isAllowed(value: number): boolean {
    if (typeof value !== 'number' || !Number.isFinite(value)) return false;
    return this.matches({ value, decimals: decimalsOf(value), percent: false });
  }
}

// ── the check ────────────────────────────────────────────────────────────

export interface HikuGroundingResult {
  ok: boolean;
  unsupported: HikuNumeral[];
}

export function checkGrounding(text: string, allowed: HikuAllowedNumbers, exemptPhrases: readonly string[] = []): HikuGroundingResult {
  const unsupported = checkedNumerals(text, exemptPhrases).filter((n) => !allowed.matches(n));
  return { ok: unsupported.length === 0, unsupported };
}

/** Replace each unsupported numeral's original span with "(not in the data)". */
export function replaceUnsupported(text: string, unsupported: readonly HikuNumeral[], replacement: string = HIKU_GUARD_TEXT.notInData): string {
  let out = text;
  for (const n of [...unsupported].sort((a, b) => b.start - a.start)) out = `${out.slice(0, n.start)}${replacement}${out.slice(n.end)}`;
  return out;
}

/** The repair hint (design 6.3), listing the unsupported numbers as written (deduplicated, at most 12). */
export function groundingRepairHint(unsupported: readonly HikuNumeral[]): string {
  const list = [...new Set(unsupported.map((n) => n.raw.replace(/[*_`~]/g, '').trim()))].slice(0, 12);
  return `these numbers are not in the data: ${list.join(', ')}; use a tool, calc.compute, or drop them`;
}
