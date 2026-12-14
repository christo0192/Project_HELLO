/**
 * Ask Hiku: redaction for everything the engine stores about a tool call (args, result summaries),
 * and for text read for the model (shapers, attachment text).
 *
 * Key handling is still `redactForAudit`'s (lib/audit.ts, unchanged): known PII-carrying keys
 * (`transcript`, `password`, `authorization`, ...) are dropped. String values, however, never reach
 * its patterns any more (R51): its e-mail pattern backtracks quadratically on a long run of address
 * characters (a 32,000-character string took 1 to 2 s). `redactForAudit` runs on a skeleton whose
 * strings are short placeholders, and every string is masked by `maskText` below instead: a single
 * pass per rule, linear in the length, no backtracking pattern. It masks a superset of what the
 * audit patterns mask, plus the three gaps found in review:
 *
 *  1. The brain turns every `@` into U+FF20 (R23): strings are NFKC-normalised first (U+FF20 -> `@`,
 *     fullwidth digits -> digits); e-mail addresses are matched in any letter case.
 *  2. Phone numbers written with spaces, dashes or dots (`+1 555 010 0000`): any run of 10 or more
 *     digits with single separators between them (and an optional leading +).
 *  3. Phone numbers as JSON numbers: any integer of 10 or more digits.
 *
 * Bounds (R51): every string is cut to REDACT_MAX_CHARS (with "[cut N chars]") and every object key
 * to REDACT_MAX_KEY_CHARS BEFORE normalisation and before any rule runs.
 */

import { redactForAudit } from '../audit.js';

export const REDACTED = '[REDACTED]';
export const REDACT_MAX_CHARS = 4_000;
export const REDACT_MAX_KEY_CHARS = 200;

/** At most `max` UTF-16 units, never ending on half a surrogate pair. */
export function headOf(s: string, max: number): string {
  if (s.length <= max) return s;
  let head = s.slice(0, max);
  const last = head.charCodeAt(head.length - 1);
  if (last >= 0xd800 && last <= 0xdbff) head = head.slice(0, -1);
  return head;
}

/** A string cut to the redaction cap before any rule runs (R51). */
export function capForRedaction(s: string): string {
  return s.length > REDACT_MAX_CHARS ? `${headOf(s, REDACT_MAX_CHARS)}[cut ${s.length - REDACT_MAX_CHARS} chars]` : s;
}

// ── the linear masker ───────────────────────────────────────────────────

const SEPARATORS = new Set([...'"\'<>()[]{},;:']);

function isSpace(code: number): boolean {
  return code <= 0x20 || code === 0x85 || code === 0xa0 || code === 0x1680 || (code >= 0x2000 && code <= 0x200a)
    || code === 0x2028 || code === 0x2029 || code === 0x202f || code === 0x205f || code === 0x3000 || code === 0xfeff;
}

/** An e-mail separator: whitespace or one of `"'<>()[]{},;:` (the old pattern's class). */
function isSep(s: string, i: number): boolean {
  return isSpace(s.charCodeAt(i)) || SEPARATORS.has(s[i]);
}

function isDigit(code: number): boolean {
  return code >= 0x30 && code <= 0x39;
}

function isLetter(code: number): boolean {
  return (code >= 0x41 && code <= 0x5a) || (code >= 0x61 && code <= 0x7a);
}

function isAlnum(code: number): boolean {
  return isDigit(code) || isLetter(code);
}

function isWord(code: number): boolean {
  return isAlnum(code) || code === 0x5f;
}

/** Replace the given non-overlapping, ordered ranges with REDACTED. */
function applyRanges(s: string, ranges: Array<[number, number]>): string {
  if (ranges.length === 0) return s;
  let out = '';
  let from = 0;
  for (const [a, b] of ranges) {
    if (a < from) continue;
    out += s.slice(from, a) + REDACTED;
    from = b;
  }
  return out + s.slice(from);
}

/**
 * E-mail addresses: for each `@`, the run of non-separators to its left (stopping at another `@`)
 * must be non-empty and the run to its right must contain a `.` followed by two or more letters.
 * The left part and the WHOLE right run are masked. Each character is visited a bounded number of
 * times: run ends and the last `.xx` of a run are computed once per run.
 */
/** The at sign in any of its forms: ASCII, fullwidth U+FF20 (what the brain writes, R23) and small U+FE6B. */
function isAt(code: number): boolean {
  return code === 0x40 || code === 0xff20 || code === 0xfe6b;
}

/** The index of the next at sign (any form) at or after `from`, or -1. One pass. */
function nextAt(s: string, from: number): number {
  for (let i = Math.max(0, from); i < s.length; i += 1) if (isAt(s.charCodeAt(i))) return i;
  return -1;
}

function maskEmails(s: string): string {
  const ranges: Array<[number, number]> = [];
  let from = 0;
  let runEnd = -1;
  let runDotLetters = -1;
  let at = nextAt(s, 0);
  while (at !== -1) {
    if (at >= runEnd) {
      // A new run: where it ends, and the last index of a '.' followed by 2+ letters inside it.
      let r = at + 1;
      runDotLetters = -1;
      while (r < s.length && !isSep(s, r)) {
        if (s[r] === '.' && r + 2 < s.length && isLetter(s.charCodeAt(r + 1)) && isLetter(s.charCodeAt(r + 2))) runDotLetters = r;
        r += 1;
      }
      runEnd = r;
    }
    let l = at;
    while (l > from && !isSep(s, l - 1) && !isAt(s.charCodeAt(l - 1))) l -= 1;
    if (l < at && runDotLetters > at) {
      ranges.push([l, runEnd]);
      from = runEnd;
      at = nextAt(s, runEnd);
      continue;
    }
    at = nextAt(s, at + 1);
  }
  return applyRanges(s, ranges);
}

/** An area code in parentheses at `i`: `(` + 2 to 5 digits + `)`. The index after `)`, else -1. Bounded look-ahead. */
function areaCodeEnd(s: string, i: number): number {
  if (s[i] !== '(') return -1;
  let k = i + 1;
  while (k < s.length && k - i <= 6 && isDigit(s.charCodeAt(k))) k += 1;
  const n = k - i - 1;
  return n >= 2 && n <= 5 && s[k] === ')' ? k + 1 : -1;
}

/**
 * Phone-like digit runs: an optional `+`, then 10 or more digits with single ` `, `.` or `-` between
 * groups; a group may be an area code in parentheses (`(555) 010-0000`, `+1 (555) 010-0000`). A date
 * in parentheses is not an area code (it has separators inside), so `(2026-12-14) 10` is left alone.
 */
function maskDigitRuns(s: string): string {
  const ranges: Array<[number, number]> = [];
  let i = 0;
  while (i < s.length) {
    const startsPlus = s[i] === '+' && i + 1 < s.length && isDigit(s.charCodeAt(i + 1));
    const startsArea = !startsPlus && s[i] === '(' && areaCodeEnd(s, i) !== -1;
    if (!startsPlus && !startsArea && !isDigit(s.charCodeAt(i))) {
      i += 1;
      continue;
    }
    const start = i;
    let j = startsPlus ? i + 1 : i;
    let digits = 0;
    while (j < s.length) {
      if (isDigit(s.charCodeAt(j))) {
        digits += 1;
        j += 1;
        continue;
      }
      const area = areaCodeEnd(s, j);
      if (area !== -1) {
        digits += area - j - 2;
        j = area;
        continue;
      }
      const sep = s[j] === ' ' || s[j] === '.' || s[j] === '-';
      if (sep && j + 1 < s.length && (isDigit(s.charCodeAt(j + 1)) || areaCodeEnd(s, j + 1) !== -1)) {
        j += 1;
        continue;
      }
      break;
    }
    if (digits >= 10) ranges.push([start, j]);
    i = Math.max(j, i + 1);
  }
  return applyRanges(s, ranges);
}

/** Prefixed keys at a word start (the audit's API-key rule); fixed lengths, so constant per check. */
const KEY_PREFIX = /(?:sk-[A-Za-z0-9]{20}|gh[psuoar]_[A-Za-z0-9]{16}|xox[bpsa]-[A-Za-z0-9-]{8}|AKIA[A-Z0-9]{16})/y;

function isTokenChar(code: number): boolean {
  return isWord(code) || code === 0x2d /* - */;
}

/**
 * Credentials (the audit patterns, linear): `Bearer <token>`; a JWT (three dot-joined segments of
 * token characters, the first from `eyJ` on, each 10+ long); `sk-` + 20, `gh?_` + 16, `xox?-` + 8
 * and `AKIA` + 16 at a word start (masked to the end of the run); and words of 30+ letters and
 * digits with no underscore (the high-entropy rule). One pass over "token runs" of letters, digits,
 * `_`, `-` and `.`; inside a run every position is looked at a bounded number of times.
 */
function maskCredentials(s: string): string {
  const ranges: Array<[number, number]> = [];
  const lower = s.toLowerCase();
  let i = 0;
  while (i < s.length) {
    if (lower.charCodeAt(i) === 0x62 && lower.startsWith('bearer', i) && (i === 0 || !isWord(s.charCodeAt(i - 1)))) {
      let j = i + 6;
      if (j < s.length && isSpace(s.charCodeAt(j))) {
        while (j < s.length && isSpace(s.charCodeAt(j))) j += 1;
        let k = j;
        while (k < s.length && !isSpace(s.charCodeAt(k)) && s[k] !== '"') k += 1;
        if (k > j) {
          ranges.push([i, k]);
          i = k;
          continue;
        }
      }
    }
    if (!isTokenChar(s.charCodeAt(i)) && s[i] !== '.') {
      i += 1;
      continue;
    }
    let j = i;
    while (j < s.length && (isTokenChar(s.charCodeAt(j)) || s[j] === '.')) j += 1;
    const masked = maskTokenRun(s, i, j);
    for (const r of masked) ranges.push(r);
    i = j;
  }
  ranges.sort((a, b) => a[0] - b[0]);
  return applyRanges(s, ranges);
}

/** The ranges to mask inside one token run [from, to). */
function maskTokenRun(s: string, from: number, to: number): Array<[number, number]> {
  // Prefixed keys at a word start: masked to the end of the run.
  for (let k = from; k < to; k += 1) {
    if (k > from && isWord(s.charCodeAt(k - 1))) continue;
    KEY_PREFIX.lastIndex = k;
    if (KEY_PREFIX.test(s)) return [[k, to]];
  }
  // A JWT: segments split by '.', three consecutive of 10+ token characters, the first from 'eyJ' on.
  const segments: Array<[number, number]> = [];
  let a = from;
  for (let k = from; k <= to; k += 1) {
    if (k === to || s[k] === '.') {
      segments.push([a, k]);
      a = k + 1;
    }
  }
  for (let n = 0; n + 2 < segments.length; n += 1) {
    const [s0, e0] = segments[n];
    // Searched inside this segment only (linear over the run).
    let e = -1;
    for (let k = s0; k + 2 < e0; k += 1) {
      if (s.charCodeAt(k) === 0x65 && s.charCodeAt(k + 1) === 0x79 && s.charCodeAt(k + 2) === 0x4a) {
        e = k;
        break;
      }
    }
    if (e === -1) continue;
    const ok = e0 - e >= 10 && segments[n + 1][1] - segments[n + 1][0] >= 10 && segments[n + 2][1] - segments[n + 2][0] >= 10;
    if (ok) return [[e, segments[n + 2][1]]];
  }
  // Words of 30+ letters and digits, bounded by non-word characters, with no underscore.
  const out: Array<[number, number]> = [];
  let k = from;
  while (k < to) {
    if (!isWord(s.charCodeAt(k))) {
      k += 1;
      continue;
    }
    let e = k;
    let underscore = false;
    while (e < to && isWord(s.charCodeAt(e))) {
      if (s.charCodeAt(e) === 0x5f) underscore = true;
      e += 1;
    }
    if (!underscore && e - k >= 30) out.push([k, e]);
    k = e;
  }
  return out;
}

const TEXT_KEYWORDS = ['transcript', 'resume_text', 'resume_content', 'candidate_text', 'bot_text'];

/** The audit's text-block rule: one of the keywords as a word, then up to 1,000 characters of its line. */
function maskTextBlocks(s: string): string {
  const lower = s.toLowerCase();
  const found: Array<[number, number]> = [];
  for (const word of TEXT_KEYWORDS) {
    let at = lower.indexOf(word);
    while (at !== -1) {
      const before = at === 0 || !isWord(s.charCodeAt(at - 1));
      const after = at + word.length >= s.length || !isWord(s.charCodeAt(at + word.length));
      if (before && after) {
        let end = at + word.length;
        const limit = Math.min(s.length, end + 1000);
        while (end < limit && s[end] !== '\n' && s[end] !== '\r') end += 1;
        found.push([at, end]);
        at = lower.indexOf(word, end);
      } else {
        at = lower.indexOf(word, at + 1);
      }
    }
  }
  found.sort((a, b) => a[0] - b[0]);
  return applyRanges(s, found);
}

/**
 * Mask personal data and credentials in one string: linear time, no backtracking pattern. The
 * string is cut to REDACT_MAX_CHARS first unless `capped` is false (the caller cut it already).
 */
export function maskText(input: string, capped = true): string {
  const s = capped ? capForRedaction(input) : input;
  return maskDigitRuns(maskEmails(maskCredentials(maskTextBlocks(s))));
}

// ── objects ─────────────────────────────────────────────────────────────

function normalise(value: unknown, depth: number): unknown {
  if (depth > 64) return null;
  if (typeof value === 'string') return capForRedaction(value).normalize('NFKC');
  if (Array.isArray(value)) return value.map((v) => normalise(v, depth + 1));
  if (value && typeof value === 'object') {
    const out: Record<string, unknown> = Object.create(null);
    for (const [k, v] of Object.entries(value)) out[headOf(k, REDACT_MAX_KEY_CHARS)] = normalise(v, depth + 1);
    return out;
  }
  return value;
}

const PLACEHOLDER_PREFIX = '';

/** Every string swapped for a short placeholder, so `redactForAudit`'s patterns only see those. */
function skeleton(value: unknown, strings: string[], depth: number): unknown {
  if (depth > 64) return null;
  if (typeof value === 'string') {
    strings.push(value);
    return `${PLACEHOLDER_PREFIX}${strings.length - 1}`;
  }
  if (Array.isArray(value)) return value.map((v) => skeleton(v, strings, depth + 1));
  if (value && typeof value === 'object') {
    const out: Record<string, unknown> = Object.create(null);
    for (const [k, v] of Object.entries(value)) out[k] = skeleton(v, strings, depth + 1);
    return out;
  }
  return value;
}

const SHA256_HEX = /^[0-9a-f]{64}$/;

function finish(value: unknown, strings: readonly string[], depth: number, key = ''): unknown {
  if (depth > 64) return null;
  if (typeof value === 'string') {
    if (value.startsWith(PLACEHOLDER_PREFIX)) {
      const original = strings[Number(value.slice(PLACEHOLDER_PREFIX.length))];
      // A digest of free text (registry `digestFreeText`) is kept: 64 hex characters hold no personal data.
      if (typeof original === 'string' && key === 'sha256' && SHA256_HEX.test(original)) return original;
      if (typeof original === 'string') return maskText(original, false);
    }
    return maskText(value, true);
  }
  if (typeof value === 'number') return Number.isFinite(value) && Math.abs(Math.trunc(value)) >= 1e9 ? REDACTED : value;
  if (Array.isArray(value)) return value.map((v) => finish(v, strings, depth + 1));
  if (value && typeof value === 'object') {
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(value)) {
      if (k === '__proto__') continue;
      out[k] = finish(v, strings, depth + 1, k);
    }
    return out;
  }
  return value;
}

/** A redacted, JSON-safe copy of `value` for storage. */
export function redactForHiku(value: unknown): unknown {
  const strings: string[] = [];
  const shape = skeleton(normalise(value, 0), strings, 0);
  return finish(redactForAudit(shape), strings, 0);
}
