/**
 * Ask Hiku: the grounding check (design 6.3; the S4 adversarial review S3). Pure functions, no I/O,
 * no model call.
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
 * 10 and 12, both ends checked), an integer with optional thousands separators (Western 1,234,567 or
 * Indian 1,23,456; any other comma separates numbers), an optional decimal part, then either a
 * percent ("%", "percent", "per cent") or a MAGNITUDE (review S3: "10k", "5L", "2Cr", "5 lakh",
 * "2 crore", "3 million", "1.4e5" are checked as 10,000 / 500,000 / 20,000,000 / … ). Digits glued to a
 * preceding letter are a name (R1, Q3, M047, v2), except currency and unit prefixes (Rs, INR, USD,
 * EUR, GBP, x), which are checked numbers.
 *
 * Exempt in a reply (never checked), design 6.3 as tightened by review S3: numbers written in words;
 * bare integers 0-10 (no sign, separator, decimals, percent or magnitude); list markers at the start
 * of a line; positions ("question 3", "step 2", "#4") and ordinals up to 10th (a larger ordinal is
 * checked); dates and times (ISO dates and date-times, "14 Dec", "Dec 14", "Dec 2026", a slash pair
 * that is a valid day/month such as "14/12" or "12/14", HH:MM, "9 am", "21:00 IST"); a 4-digit year
 * 2000-2100 only in a date context ("in 2026", "since 2025", "Q3 2026", "FY 2026"); version strings
 * ("2.3.1"); UUIDs and `cand:` references; durations shown in a server-built card of this turn
 * (passed in as exact phrases).
 *
 * Allowed sources (the engine assembles them): this chat's successful tool result summaries and stored
 * reports of the last 7 days, the user's messages, this step's `<hiku_context>`, calculator results.
 * On the SOURCE side, ids, ISO timestamps, UUIDs, times, dates and version strings are not
 * harvested (review S3: a `created_at` would otherwise allow every number from 0 to 59), and JSON keys
 * that name an id, a timestamp, a hash or a sequence are skipped.
 *
 * Percentages the data declares (ruling R57): a JSON number (or a numeral inside a string) under a key
 * ending in `percent`, `percentage` or `_pct` (case-insensitive: `weight_percent`, `rate_percent`,
 * `weightPercent`, `percent`) is a DECLARED percentage: it allows "60%", "60 percent" and the bare
 * "60" (Hiku writes "Weight: 60."), but the bare number never directly before a count noun ("60
 * calls", "60 candidates", "60 questions", "60 metrics", "60 days" …: those need a count of 60). A
 * number under a key ending in `_bps` / `basis_points` (or camelCase `weightBps`) allows its value
 * divided by 100 as a percentage (6000 -> "60%") and stays the plain 6000 it was; nothing else. A string that itself reads
 * "18.3%" is a percentage as before. Nothing else loosens.
 *
 * Matching (design 6.3): separators removed; a stated number may be a rounding of a source number
 * (rounding the source to the stated decimals gives the stated value: 0.6127 -> "61%", "61.3%").
 * The percent flag is kept (review S3): a plain count of 61 does NOT allow "61%"; the only bridge is
 * ratio x 100 (a source ratio of at most 1, such as 0.61, allows "61%"; a source "61%" allows "0.61"). A magnitude is compared in
 * its own unit ("1.4k" matches 1,412). Sign is presentation ("down 12%" and "-12%" state the magnitude
 * of -0.12), so magnitudes are compared. Calculator operands must match a source EXACTLY (no
 * rounding tolerance).
 *
 * Every refused numeral carries a stable REASON id for the logs (never the number or the sentence):
 * `grounding:count_as_percent` (a count of that value exists, but a count is not a percentage),
 * `grounding:percent_as_count` (only a percentage of that value exists: a bare number from a
 * percentage the data did not declare, or one before a count noun), `grounding:no_source` (nothing).
 *
 * Candidate data (ruling R68): a phone number a source holds (8 to 15 digits, in any grouping, or as
 * a JSON number) may be written in the reply in any grouping, with or without its country code; the
 * matched run is left alone as a whole. "LPA" is a lakh on both sides ("18 LPA" = "18 lakh" =
 * "18,00,000"). A candidate's own words of this turn (transcript, resume facts, the scorer's reasons)
 * and Hiku's own earlier uncut replies of the chat go to a SEPARATE context pool (review M1): such a
 * number grounds a reply number only with the same unit or a shared neighbouring word, and never next
 * to a HIKU claim word (candidates, calls, scored, score, verdict, Select ...). Year ranges are dates.
 * Nothing else loosens: any other number in the reply still needs a source.
 *
 * OPEN BY DESIGN (said plainly, review S3): the direction of a change ("up" / "down") is not
 * checked; numbers written in words and bare integers 0-10 are not checked; a number the USER typed
 * is an allowed source anywhere in the reply, so a reply could attach a user's hypothetical figure
 * to a data claim (telling an echo from a claim needs meaning, not a cheap rule); a stated number
 * that happens to round from an unrelated source number passes.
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
  /** Magnitude in the stated unit, separators removed (always >= 0). */
  value: number;
  decimals: number;
  percent: boolean;
  negative: boolean;
  /** True when the number had thousands separators. */
  grouped: boolean;
  /** The magnitude suffix's factor (1000 for "k", 1e5 for "lakh" / "L", 1e7 for "crore" / "Cr"), else 1. */
  multiplier: number;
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

// ── masked regions (on the normalised text) ──────────────────────────────

const MONTHS_CI = '(?:jan(?:uary)?|feb(?:ruary)?|mar(?:ch)?|apr(?:il)?|june?|july?|aug(?:ust)?|sep(?:t(?:ember)?)?|oct(?:ober)?|nov(?:ember)?|dec(?:ember)?)';

/** Ids, timestamps, dates, times and versions: exempt in a reply AND never harvested as a source. */
const DATE_ID_PATTERNS: RegExp[] = [
  /\b[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\b/gi,
  /\bcand:[0-9A-Za-z-]{1,64}/g,
  // ISO dates and date-times.
  /\b\d{4}-\d{2}-\d{2}(?:[T ]\d{2}:\d{2}(?::\d{2}(?:\.\d{1,9})?)?(?:Z|[+-]\d{2}:?\d{2})?)?(?!\d)/g,
  // Times: HH:MM(:SS) with optional am/pm and IST; "9 am"; "9 IST".
  /\b\d{1,2}:\d{2}(?::\d{2})?(?:\s?(?:am|pm|a\.m\.|p\.m\.))?(?:\s?IST)?(?!\d)/gi,
  /\b\d{1,2}\s?(?:am|pm|a\.m\.|p\.m\.)(?![a-z])/gi,
  /\b\d{1,2}\s?IST\b/g,
  // Month-name dates: "14 Dec", "14th of December 2026", "Dec 14", "December 14, 2026", "Dec 2026".
  new RegExp(`\\b\\d{1,2}(?:st|nd|rd|th)?\\s+(?:of\\s+)?${MONTHS_CI}\\b\\.?(?:,?\\s+\\d{4})?`, 'gi'),
  new RegExp(`\\b${MONTHS_CI}\\.?\\s+\\d{1,2}(?:st|nd|rd|th)?\\b(?:,?\\s+\\d{4})?`, 'gi'),
  new RegExp(`\\b${MONTHS_CI}\\.?\\s+\\d{4}\\b`, 'gi'),
  /\b\d{1,2}(?:st|nd|rd|th)?\s+(?:of\s+)?May\b(?:,?\s+\d{4})?/g,
  /\bMay\s+\d{1,2}(?:st|nd|rd|th)?\b(?:,?\s+\d{4})?/g,
  // Year ranges ("2019-2023", "2019 – 2023"): dates, never a count or a phone number (review M1).
  /\b(?:19|20)\d{2}\s?[-–]\s?(?:19|20)\d{2}\b/g,
  // Version strings: 2.3.1 (three or more dot-separated parts).
  /\b\d+(?:\.\d+){2,}\b/g,
  // Id-like tokens: letters and digits mixed, 12+ characters, or long hex.
  /\b(?=[A-Za-z0-9_-]{12,}\b)(?=[A-Za-z0-9_-]*[A-Za-z])(?=[A-Za-z0-9_-]*\d)[A-Za-z0-9_-]+\b/g,
];

/** Exempt in a reply only (they say where, not how many). */
const REPLY_ONLY_PATTERNS: RegExp[] = [
  // List markers at the start of a line.
  /^[ \t]*\d{1,3}[.)](?=\s)/gm,
  // Positions: "question 3", "step 2", "Q 3", "#4", "no. 5".
  /\b(?:questions?|q|steps?|parts?|items?|lines?|rows?|options?|stages?|rounds?|pages?|slides?|sections?|number|no\.)\s*#?\s*\d+(?:\s*(?:and|or|to|,|-|–)\s*\d+)*(?!\d|,\d{3}|\.\d)/gi,
  /#\s?\d+/g,
];

const SLASH_RE = /\b(\d{1,2})\/(\d{1,2})(?:\/(\d{2,4}))?(?![\d/])/g;

/** A slash pair is a date only when it is a valid day/month or month/day (review S3). */
function validDayMonth(a: number, b: number): boolean {
  const dm = a >= 1 && a <= 31 && b >= 1 && b <= 12;
  const md = a >= 1 && a <= 12 && b >= 1 && b <= 31;
  return dm || md;
}

function markPatterns(norm: string, mask: Uint8Array, patterns: readonly RegExp[]): void {
  for (const re of patterns) {
    re.lastIndex = 0;
    for (const m of norm.matchAll(re)) {
      const at = m.index ?? 0;
      for (let k = at; k < at + m[0].length && k < mask.length; k += 1) mask[k] = 1;
    }
  }
  SLASH_RE.lastIndex = 0;
  for (const m of norm.matchAll(SLASH_RE)) {
    if (!validDayMonth(Number(m[1]), Number(m[2]))) continue;
    const at = m.index ?? 0;
    for (let k = at; k < at + m[0].length && k < mask.length; k += 1) mask[k] = 1;
  }
}

function exemptMask(norm: string, phrases: readonly string[]): Uint8Array {
  const mask = new Uint8Array(norm.length);
  markPatterns(norm, mask, DATE_ID_PATTERNS);
  markPatterns(norm, mask, REPLY_ONLY_PATTERNS);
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
        for (let k = at; k < at + p.length; k += 1) mask[k] = 1;
      }
      at = lower.indexOf(p, at + 1);
    }
  }
  return mask;
}

function sourceMask(norm: string): Uint8Array {
  const mask = new Uint8Array(norm.length);
  markPatterns(norm, mask, DATE_ID_PATTERNS);
  return mask;
}

// ── scanning ─────────────────────────────────────────────────────────────

const INT_RE = /\d{1,3}(?:,\d{3})+(?!\d)|\d{1,2}(?:,\d{2})+,\d{3}(?!\d)|\d+/y;
const DEC_RE = /\.\d+/y;
const PCT_RE = /\s?(?:%|percent\b|per cent\b)/iy;
const ORDINAL_RE = /(?:st|nd|rd|th)(?![\p{L}\p{N}])/uy;
const EXP_RE = /e[+-]?\d{1,3}(?![\p{L}\p{N}])/iuy;
/** Glued magnitudes ("10k", "5L", "2Cr", "3m", "2bn") and spaced words ("5 lakh", "2 crore", "3 million"). */
// R68: "LPA" (lakh per annum, how a salary is said in India) is a lakh, on both sides of the check.
const GLUED_MAGNITUDE_RE = /(k|m|mn|bn|b|l|lpa|lac|lacs|lakh|lakhs|cr|crore|crores)(?![\p{L}\p{N}])/iuy;
const WORD_MAGNITUDE_RE = /\s(thousand|lakh|lakhs|lpa|lac|lacs|crore|crores|million|millions|billion|billions|mn|bn|cr)(?![\p{L}\p{N}])/iuy;
const MAGNITUDES: Readonly<Record<string, number>> = Object.freeze({
  k: 1e3, thousand: 1e3, l: 1e5, lpa: 1e5, lac: 1e5, lacs: 1e5, lakh: 1e5, lakhs: 1e5, cr: 1e7, crore: 1e7, crores: 1e7,
  m: 1e6, mn: 1e6, million: 1e6, millions: 1e6, b: 1e9, bn: 1e9, billion: 1e9, billions: 1e9,
});
/** Currency and unit prefixes glued to a number: the number is still checked (review S3). */
const PREFIXES = new Set(['rs', 'inr', 'usd', 'eur', 'gbp', 'aed', 'sgd', 'x']);
const YEAR_CONTEXT_RE = /\b(?:in|since|by|from|until|till|through|of|during|year|fy|for|before|after|early|late|mid|circa|around|q[1-4]|h[12])\s*$/i;

interface Scanned extends HikuNumeral {
  /** Norm index of the first digit. */
  normStart: number;
  /** A name such as R1 or M047 (digits glued to a preceding letter that is not a prefix). */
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
    const leadingDot = ch === '.' && isDigit(norm[i + 1]) && !isDigit(norm[i - 1]) && !(norm[i - 1] !== undefined && LETTER.test(norm[i - 1]));
    if (!isDigit(ch) && !leadingDot) {
      i += 1;
      continue;
    }
    const prev = norm[i - 1];
    if (!leadingDot && prev !== undefined && LETTER.test(prev)) {
      // The letters right before the digits: a currency / unit prefix is not a name.
      let k = i;
      while (k > 0 && LETTER.test(norm[k - 1])) k -= 1;
      const letters = norm.slice(k, i).toLowerCase();
      const wordStart = k === 0 || !/[\p{L}\p{N}]/u.test(norm[k - 1]);
      if (!(wordStart && PREFIXES.has(letters))) {
        // A name (R1, Q3, M047, v2, covid19): consume the whole word, never checked.
        let j = i;
        while (j < norm.length && /[\p{L}\p{N}]/u.test(norm[j])) j += 1;
        out.push({ ...emptyNumeral(mapped, text, i, j), normStart: i, glued: true, ordinal: false });
        i = j;
        continue;
      }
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
    let multiplier = 1;
    let exponent = 0;
    EXP_RE.lastIndex = j;
    const e = EXP_RE.exec(norm);
    if (e) {
      exponent = Number(e[0].slice(1));
      j += e[0].length;
    } else {
      GLUED_MAGNITUDE_RE.lastIndex = j;
      const g = GLUED_MAGNITUDE_RE.exec(norm);
      if (g) {
        multiplier = MAGNITUDES[g[1].toLowerCase()] ?? 1;
        j += g[0].length;
      } else {
        WORD_MAGNITUDE_RE.lastIndex = j;
        const w = WORD_MAGNITUDE_RE.exec(norm);
        if (w) {
          multiplier = MAGNITUDES[w[1].toLowerCase()] ?? 1;
          j += w[0].length;
        }
      }
    }
    let percent = false;
    if (multiplier === 1 && exponent === 0) {
      PCT_RE.lastIndex = j;
      const p = PCT_RE.exec(norm);
      if (p) {
        percent = true;
        j += p[0].length;
      }
    }
    let ordinal = false;
    if (!percent && decPart === '' && multiplier === 1 && exponent === 0) {
      ORDINAL_RE.lastIndex = j;
      const o = ORDINAL_RE.exec(norm);
      if (o) {
        ordinal = true;
        j += o[0].length;
      }
    }
    let start = i;
    let negative = false;
    if (norm[i - 1] === '-' && (i - 2 < 0 || !/[\p{L}\p{N}]/u.test(norm[i - 2]))) {
      negative = true;
      start = i - 1;
    }
    // 1.4e5 is the plain number 140000 (parsed exactly, checked as written).
    const value = Number(`${intPart.replace(/,/g, '')}${decPart ? `.${decPart}` : ''}${exponent !== 0 ? `e${exponent}` : ''}`);
    const decimals = Math.max(0, decPart.length - exponent);
    const origStart = mapped.from[start];
    const origEnd = mapped.to[j - 1];
    out.push({
      start: origStart,
      end: origEnd,
      raw: text.slice(origStart, origEnd),
      value: Number.isFinite(value) ? value : Number.NaN,
      decimals,
      percent,
      negative,
      grouped,
      multiplier,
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
  return { start, end, raw: text.slice(start, end), value: Number.NaN, decimals: 0, percent: false, negative: false, grouped: false, multiplier: 1 };
}

function strip(n: Scanned): HikuNumeral {
  const { normStart: _s, glued: _g, ordinal: _o, ...numeral } = n;
  return numeral;
}

/** Every numeral of `text` that the check must look at (the exemptions above removed). */
export function checkedNumerals(text: string, exemptPhrases: readonly string[] = []): HikuNumeral[] {
  if (typeof text !== 'string' || text === '') return [];
  const mapped = mapText(text);
  const mask = exemptMask(mapped.norm, exemptPhrases);
  const result: HikuNumeral[] = [];
  for (const n of scan(mapped, text)) {
    if (n.glued || !Number.isFinite(n.value)) continue;
    if (mask[n.normStart] === 1) continue;
    const bare = !n.negative && !n.percent && !n.grouped && n.multiplier === 1 && n.decimals === 0 && Number.isInteger(n.value);
    if (bare && n.value >= 0 && n.value <= 10) continue;
    if (n.ordinal) {
      if (n.value <= 10) continue;
    } else if (bare && n.value >= 2000 && n.value <= 2100 && /^\d{4}$/.test(mapped.norm.slice(n.normStart, n.normStart + 4))) {
      // A year only in a date context (review S3).
      if (YEAR_CONTEXT_RE.test(mapped.norm.slice(Math.max(0, n.normStart - 16), n.normStart))) continue;
    }
    result.push(strip(n));
  }
  return result;
}

/** Every numeral of a source text, except ids, timestamps, dates, times and versions (review S3). */
export function sourceNumerals(text: string): HikuNumeral[] {
  if (typeof text !== 'string' || text === '') return [];
  const mapped = mapText(text);
  const mask = sourceMask(mapped.norm);
  return scan(mapped, text)
    .filter((n) => !n.glued && Number.isFinite(n.value) && mask[n.normStart] !== 1)
    .map(strip);
}

// ── the allowed set ──────────────────────────────────────────────────────

interface SourceValue {
  value: number;
  percent: boolean;
  /** R57: a percentage the data declares by its key (it may also be quoted as a bare number). */
  declared: boolean;
}

/** R57: keys whose number is a percentage (`weight_percent`, `rate_percent`, `percent`, `x_pct`). */
const PERCENT_KEY_RE = /(?:percent|percentage|(?:^|_)pct)$/i;
/** R57: keys whose number is in basis points (`weight_bps`, `basis_points`, camelCase `weightBps`). */
const BPS_KEY_RE = /(?:(?:^|_)bps|basis_?points)$/i;
const BPS_CAMEL_RE = /[a-z]Bps$/;

/** R57: a bare number directly before one of these counts things, so a percentage never grounds it. */
const COUNT_NOUN_RE =
  /^\s*(?:calls?|candidates?|questions?|metrics?|days?|hours?|hrs?|minutes?|mins?|seconds?|secs?|weeks?|months?|years?|people|persons?|applicants?|interviews?|screenings?|jobs?|roles?|agents?|engagements?|attempts?|dials?|bookings?|sessions?|messages?|users?|parts?|answers?|hires?|offers?|times|rows?|items?|steps?|scorecards?|versions?)(?![\p{L}\p{N}])/iu;

/** Whether the text right after a numeral (markup ignored) is a count noun. */
export function countNounAfter(text: string, end: number): boolean {
  return COUNT_NOUN_RE.test(text.slice(end, end + 60).replace(/[*_`~]/g, ''));
}

export type HikuGroundingReason = 'grounding:no_source' | 'grounding:count_as_percent' | 'grounding:percent_as_count';

/** At most this many distinct source values are kept (more only makes the check stricter). */
const MAX_SOURCES = 50_000;
const MAX_DEPTH = 24;

/** R68: a phone number is 8 to 15 digits (E.164 allows 15); at most this many are kept as sources. */
const PHONE_MIN_DIGITS = 8;
const PHONE_MAX_DIGITS = 15;
const PHONE_SOURCES_MAX = 2_000;
/**
 * Digits with at most one space, dot or dash between them, optionally after a `+` or a bracketed
 * country code ("(+91) 000 001 1111"). No other bracket: "98765 43210 (4 attempts)" is the number and
 * then a count, never one run (review N1).
 */
const PHONE_RUN_RE = /\+?(?:\(\+?\d{1,4}\)[ .-]?)?\d(?:[ .-]?\d){7,14}/g;
const PHONE_SCAN_MAX_CHARS = 20_000;
const YEAR_RANGE_RE = /^(?:19|20)\d{2}[ .-]?(?:19|20)\d{2}$/;

// ── candidate words and Hiku's own earlier replies: a separate pool, with context (review M1) ──

/**
 * A number from text a candidate wrote or said (transcript, resume, the scorer's reasons) or from one of
 * Hiku's own earlier replies, kept WITH its context: its unit and the content words around it. Such a
 * number grounds a reply number only when (a) both carry the same unit (days, weeks, months, years,
 * hours, minutes, LPA / lakh, crore, thousand, million, %, a currency), or (b) the reply keeps one of
 * the same neighbouring content words ("team of 12" said as "a team of 12"). Never in a HIKU claim:
 * a reply number next to a claim word (candidates, calls, screenings, scored, score, overall, level,
 * verdict, rank, Select / Borderline / Reject, dialled, "out of") needs real tool data, whatever the
 * neighbours. So "Christy scored 17 candidates today" is never grounded by a transcript's "team of 17".
 */
interface ContextValue {
  value: number;
  units: ReadonlySet<string>;
  words: ReadonlySet<string>;
}

const CONTEXT_SOURCES_MAX = 5_000;
const CONTEXT_WINDOW_WORDS = 4;
const CONTEXT_SPAN_CHARS = 80;
const WORD_RE = /[\p{L}][\p{L}'’]*/gu;
const SENTENCE_END_RE = /[.!?;](?:\s|$)|\n/g;
const STOPWORDS = new Set([
  'a', 'an', 'the', 'of', 'is', 'was', 'were', 'are', 'be', 'been', 'and', 'or', 'to', 'in', 'on', 'at', 'for', 'with',
  'my', 'her', 'his', 'their', 'its', 'our', 'your', 'about', 'around', 'roughly', 'nearly', 'almost', 'over', 'under', 'i', 'it',
  'she', 'he', 'they', 'we', 'you', 'that', 'this', 'by', 'from', 'as', 'so', 'said', 'says', 'say', 'has', 'have', 'had',
  'than', 'more', 'less', 'just', 'only', 'also', 'still', 'what', 'which', 'who', 'all', 'some', 'there', 'here', 'me',
]);
const UNIT_WORDS: Readonly<Record<string, string>> = Object.freeze({
  day: 'day', days: 'day', week: 'week', weeks: 'week', wk: 'week', wks: 'week', month: 'month', months: 'month', mo: 'month',
  year: 'year', years: 'year', yr: 'year', yrs: 'year', hour: 'hour', hours: 'hour', hr: 'hour', hrs: 'hour',
  minute: 'minute', minutes: 'minute', min: 'minute', mins: 'minute',
});
const MULTIPLIER_UNITS: Readonly<Record<number, string>> = Object.freeze({ 1e3: 'thousand', 1e5: 'lakh', 1e6: 'million', 1e7: 'crore', 1e9: 'billion' });
const CURRENCY_BEFORE_RE = /(?:₹|\$|£|€|\b(?:rs\.?|inr|usd|eur|gbp|aed|sgd))\s?$/i;
/** Claim words, as stems (a trailing "s" taken off): a reply number next to one needs tool data. */
const CLAIM_STEMS = new Set([
  'candidate', 'call', 'called', 'dial', 'dialled', 'dialed', 'screening', 'screened', 'score', 'scored', 'overall', 'level',
  'verdict', 'rank', 'ranked', 'ranking', 'select', 'selected', 'borderline', 'reject', 'rejected', 'scorecard',
]);

function stem(word: string): string {
  const w = word.toLowerCase().replace(/['’]s$/, '');
  return w.length > 3 && w.endsWith('s') ? w.slice(0, -1) : w;
}

/** The words of the same sentence right before and right after a span (at most four each). */
function neighbours(text: string, start: number, end: number): { before: string[]; after: string[] } {
  let left = text.slice(Math.max(0, start - CONTEXT_SPAN_CHARS), start);
  let lastEnd = -1;
  for (const m of left.matchAll(SENTENCE_END_RE)) lastEnd = (m.index ?? 0) + m[0].length;
  if (lastEnd >= 0) left = left.slice(lastEnd);
  let right = text.slice(end, end + CONTEXT_SPAN_CHARS);
  const firstEnd = right.search(SENTENCE_END_RE);
  if (firstEnd >= 0) right = right.slice(0, firstEnd);
  const before = [...left.matchAll(WORD_RE)].map((m) => m[0].toLowerCase()).slice(-CONTEXT_WINDOW_WORDS);
  const after = [...right.matchAll(WORD_RE)].map((m) => m[0].toLowerCase()).slice(0, CONTEXT_WINDOW_WORDS);
  return { before, after };
}

/** The units a numeral carries: its percent or magnitude, the unit word after it, a currency before it. */
function unitsOf(text: string, n: HikuNumeral, after: readonly string[]): Set<string> {
  const units = new Set<string>();
  if (n.percent) units.add('percent');
  const m = MULTIPLIER_UNITS[n.multiplier];
  if (m) units.add(m);
  const next = after[0];
  if (n.multiplier === 1 && next && UNIT_WORDS[next]) units.add(UNIT_WORDS[next]);
  if (CURRENCY_BEFORE_RE.test(text.slice(Math.max(0, n.start - 6), n.start))) units.add('currency');
  return units;
}

function contentWords(words: readonly string[]): Set<string> {
  return new Set(words.filter((w) => !STOPWORDS.has(w) && !UNIT_WORDS[w]).map(stem));
}

/** Whether a reply numeral sits in a HIKU claim (a claim word, or "out of", within its window). */
function inClaim(before: readonly string[], after: readonly string[]): boolean {
  const window = [...before, ...after];
  if (window.some((w) => CLAIM_STEMS.has(stem(w)))) return true;
  for (let i = 0; i + 1 < after.length; i += 1) if (after[i] === 'out' && after[i + 1] === 'of') return true;
  return false;
}

/** Every phone-shaped run of a text (bounded: the text is cut first, at most 200 runs). */
function phoneRuns(text: string): Array<{ text: string; digits: string }> {
  const out: Array<{ text: string; digits: string }> = [];
  const s = text.length > PHONE_SCAN_MAX_CHARS ? text.slice(0, PHONE_SCAN_MAX_CHARS) : text;
  for (const m of s.matchAll(PHONE_RUN_RE)) {
    const digits = m[0].replace(/\D/g, '');
    if (YEAR_RANGE_RE.test(m[0].trim())) continue;
    if (digits.length >= PHONE_MIN_DIGITS && digits.length <= PHONE_MAX_DIGITS) out.push({ text: m[0], digits });
    if (out.length >= 200) break;
  }
  return out;
}
/** JSON keys whose values are never numbers anyone states (review S3). */
const SKIP_KEY_RE = /(?:^|_)(?:id|ids|uuid|at|hash|sha|seq|token|version|ref)$/i;
const ISO_OR_ID_RE = /^(?:\d{4}-\d{2}-\d{2}(?:[T ][0-9:.]+(?:Z|[+-]\d{2}:?\d{2})?)?|[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})$/i;

function roundTo(x: number, decimals: number): number {
  const f = 10 ** decimals;
  return Math.round(x * f + (x >= 0 ? 1e-9 : -1e-9)) / f;
}

function close(a: number, b: number): boolean {
  return Math.abs(a - b) <= 1e-9 * Math.max(1, Math.abs(a), Math.abs(b));
}

/**
 * The numbers a reply may state (design 6.3 allowed sources), assembled by the engine from this
 * chat's successful tool result summaries and stored report data of the last 7 days, the user's
 * messages, this step's `<hiku_context>` and calculator results.
 */
export class HikuAllowedNumbers implements HikuGroundingView {
  private readonly values: SourceValue[] = [];
  private readonly seen = new Set<string>();
  /** R68: the digits of every phone number in the sources (a reply may write one in any grouping). */
  private readonly phones = new Set<string>();
  /** Review M1: numbers from a candidate's words and Hiku's earlier replies, each with its context. */
  private readonly contextValues: ContextValue[] = [];

  /**
   * Review M1: a candidate's own words (transcript, resume facts, the scorer's reasons) or one of Hiku's
   * own earlier replies. Its numbers ground a reply number only with the same unit or neighbouring word,
   * and never in a HIKU claim (`matchesInContext`); its phone numbers are phone sources as before.
   */
  addContextText(text: string): void {
    if (typeof text !== 'string' || text === '') return;
    const capped = text.length > PHONE_SCAN_MAX_CHARS ? text.slice(0, PHONE_SCAN_MAX_CHARS) : text;
    for (const run of phoneRuns(capped)) this.addPhone(run.digits);
    for (const n of sourceNumerals(capped)) {
      if (this.contextValues.length >= CONTEXT_SOURCES_MAX) return;
      const { before, after } = neighbours(capped, n.start, n.end);
      this.contextValues.push({ value: n.value * n.multiplier, units: unitsOf(capped, n, after), words: contentWords([...before, ...after]) });
    }
  }

  /** Review M1: whether a reply numeral is grounded by the context pool (see ContextValue). */
  matchesInContext(text: string, n: HikuNumeral): boolean {
    if (this.contextValues.length === 0) return false;
    const { before, after } = neighbours(text, n.start, n.end);
    if (inClaim(before, after)) return false;
    const units = unitsOf(text, n, after);
    const words = contentWords([...before, ...after]);
    const stated = Math.abs(n.value);
    const d = Math.max(0, Math.min(10, n.decimals));
    const unit = n.multiplier && n.multiplier > 0 ? n.multiplier : 1;
    const tolerance = 1e-9 * Math.max(1, stated);
    for (const c of this.contextValues) {
      if (Math.abs(roundTo(Math.abs(c.value) / unit, d) - stated) > tolerance) continue;
      for (const u of units) if (c.units.has(u)) return true;
      for (const w of words) if (c.words.has(w)) return true;
    }
    return false;
  }

  get size(): number {
    return this.values.length;
  }

  /** R68: a source phone number, as its digits (8 to 15 of them). */
  private addPhone(digits: string): void {
    if (digits.length >= PHONE_MIN_DIGITS && digits.length <= PHONE_MAX_DIGITS && this.phones.size < PHONE_SOURCES_MAX) this.phones.add(digits);
  }

  /**
   * R68: the phone numbers written in a reply that are the same number as a source phone (the same
   * digits, or the same national number with or without its country code), as exact phrases the check
   * then leaves alone. Any other phone-shaped run is checked digit group by digit group as before.
   */
  knownPhonePhrases(text: string): string[] {
    if (this.phones.size === 0 || typeof text !== 'string') return [];
    const out: string[] = [];
    for (const run of phoneRuns(text)) {
      for (const known of this.phones) {
        if (known === run.digits || (run.digits.length >= PHONE_MIN_DIGITS && known.endsWith(run.digits)) || (known.length >= PHONE_MIN_DIGITS && run.digits.endsWith(known))) {
          out.push(run.text);
          break;
        }
      }
    }
    return out;
  }

  addNumber(value: number, percent = false, declared = false): void {
    if (typeof value !== 'number' || !Number.isFinite(value) || this.values.length >= MAX_SOURCES) return;
    const v = Math.abs(value);
    const isDeclared = percent && declared;
    const key = `${v}|${percent ? 1 : 0}|${isDeclared ? 1 : 0}`;
    if (this.seen.has(key)) return;
    this.seen.add(key);
    this.values.push({ value: v, percent, declared: isDeclared });
  }

  addText(text: string): void {
    for (const n of sourceNumerals(text)) this.addNumber(n.value * n.multiplier, n.percent);
    for (const run of phoneRuns(text)) this.addPhone(run.digits);
  }

  /** R57: a value under a percent key (declared percentage) or a basis-points key (value / 100, a percentage). */
  private addKeyed(value: unknown, kind: 'percent' | 'bps'): void {
    // A basis-points value also stays the plain number it always was (6000); a percent key's value does not.
    const add = (v: number) => {
      if (kind === 'percent') return this.addNumber(v, true, true);
      this.addNumber(v);
      this.addNumber(v / 100, true, false);
    };
    if (typeof value === 'number') add(value);
    else if (typeof value === 'string' && !ISO_OR_ID_RE.test(value.trim())) {
      for (const n of sourceNumerals(value)) {
        if (n.multiplier !== 1) this.addNumber(n.value * n.multiplier, n.percent);
        else if (kind === 'percent' || !n.percent) add(n.value);
        else this.addNumber(n.value, true);
      }
    }
  }

  /** Numbers anywhere in a JSON value: numbers themselves, numerals inside strings; id / time keys skipped. */
  addJson(value: unknown, depth = 0, key: string | null = null): void {
    if (depth > MAX_DEPTH || this.values.length >= MAX_SOURCES) return;
    if (key !== null && SKIP_KEY_RE.test(key)) return;
    if (key !== null && (typeof value === 'number' || typeof value === 'string')) {
      if (PERCENT_KEY_RE.test(key)) return this.addKeyed(value, 'percent');
      if (BPS_KEY_RE.test(key) || BPS_CAMEL_RE.test(key)) return this.addKeyed(value, 'bps');
    }
    if (typeof value === 'number') {
      this.addNumber(value);
      // A phone number held as a JSON number (R68).
      if (Number.isSafeInteger(value) && value >= 1e7) this.addPhone(String(Math.abs(value)));
    } else if (typeof value === 'string') {
      if (!ISO_OR_ID_RE.test(value.trim())) this.addText(value);
    } else if (Array.isArray(value)) for (const v of value) this.addJson(v, depth + 1, null);
    else if (value && typeof value === 'object') for (const [k, v] of Object.entries(value)) this.addJson(v, depth + 1, k);
  }

  /** Whether a stated numeral matches a source (design 6.3 matching rule, percent flag kept). */
  matches(n: Pick<HikuNumeral, 'value' | 'decimals' | 'percent'> & { multiplier?: number }, opts: { countNoun?: boolean } = {}): boolean {
    const stated = Math.abs(n.value);
    if (!Number.isFinite(stated)) return false;
    const d = Math.max(0, Math.min(10, n.decimals));
    const unit = n.multiplier && n.multiplier > 0 ? n.multiplier : 1;
    const tolerance = 1e-9 * Math.max(1, stated);
    for (const s of this.values) {
      const sv = s.value / unit;
      if (s.percent === n.percent && Math.abs(roundTo(sv, d) - stated) <= tolerance) return true;
      // R57: a declared percentage may be quoted as a bare number ("Weight: 60"), never before a count noun.
      if (!n.percent && s.declared && unit === 1 && opts.countNoun !== true && Math.abs(roundTo(s.value, d) - stated) <= tolerance) return true;
      // The ratio x 100 bridge only from a ratio (a source of at most 1), never from a count.
      if (n.percent && !s.percent && unit === 1 && s.value <= 1 && Math.abs(roundTo(s.value * 100, d) - stated) <= tolerance) return true;
      if (!n.percent && s.percent && unit === 1 && Math.abs(roundTo(s.value / 100, d) - stated) <= tolerance) return true;
    }
    return false;
  }

  /** Why a numeral that `matches` refused was refused (R57): ids only, for the logs. */
  reasonFor(n: Pick<HikuNumeral, 'value' | 'decimals' | 'percent'> & { multiplier?: number }): HikuGroundingReason {
    const stated = Math.abs(n.value);
    const d = Math.max(0, Math.min(10, n.decimals));
    const unit = n.multiplier && n.multiplier > 0 ? n.multiplier : 1;
    const tolerance = 1e-9 * Math.max(1, stated);
    for (const s of this.values) {
      if (s.percent === n.percent || unit !== 1) continue;
      if (Math.abs(roundTo(s.value, d) - stated) <= tolerance) return n.percent ? 'grounding:count_as_percent' : 'grounding:percent_as_count';
    }
    return 'grounding:no_source';
  }

  /**
   * A calculator operand (review S3): allowed only when it EQUALS a source number exactly (no
   * rounding), or its exact ratio <-> percent counterpart (61 from "61%", 0.6127 from 61.27%).
   */
  isAllowed(value: number): boolean {
    if (typeof value !== 'number' || !Number.isFinite(value)) return false;
    const v = Math.abs(value);
    return this.values.some((s) => close(s.value, v) || (!s.percent && s.value <= 1 && close(s.value * 100, v)) || (s.percent && close(s.value / 100, v)));
  }
}

// ── the check ────────────────────────────────────────────────────────────

export interface HikuUnsupportedNumeral extends HikuNumeral {
  /** A stable reason id (R57), for the logs: never log the number or the sentence. */
  reason: HikuGroundingReason;
}

export interface HikuGroundingResult {
  ok: boolean;
  unsupported: HikuUnsupportedNumeral[];
}

export function checkGrounding(text: string, allowed: HikuAllowedNumbers, exemptPhrases: readonly string[] = []): HikuGroundingResult {
  const unsupported: HikuUnsupportedNumeral[] = [];
  const phones = allowed.knownPhonePhrases(text);
  for (const n of checkedNumerals(text, phones.length > 0 ? [...exemptPhrases, ...phones] : exemptPhrases)) {
    if (allowed.matches(n, { countNoun: !n.percent && countNounAfter(text, n.end) })) continue;
    if (allowed.matchesInContext(text, n)) continue;
    unsupported.push({ ...n, reason: allowed.reasonFor(n) });
  }
  return { ok: unsupported.length === 0, unsupported };
}

/** The distinct reason ids of a set of results, in a stable order (for a log line). */
export function groundingReasons(results: readonly HikuGroundingResult[]): HikuGroundingReason[] {
  return [...new Set(results.flatMap((r) => r.unsupported.map((u) => u.reason)))].sort();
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
  return `these numbers have no source in the data you were given: ${list.join(', ')}. Look them up with a tool or calc.compute, or rewrite those sentences without them. The user never saw the reply this replaces: do not mention it, this check or any correction, and do not take back or doubt anything your earlier replies said`;
}
