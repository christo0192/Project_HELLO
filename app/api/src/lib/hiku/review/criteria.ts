/**
 * Ask Hiku's own review (M047 S3), design A4: the criteria of a request ("ready to join", "okay with night
 * shifts", ...). Pure.
 *
 *  - A criterion is whatever the user asked, in their words: a check ("okay with night shifts?") or an open question
 *    ("what notice period did they mention?", "why are they leaving?"). Four common ones keep a stable id
 *    (notice_ready_to_join, compensation_negotiable, night_shift_ok, domain_relevance); every other one is
 *    `custom:<12 hex of the sha256 of the folded label>`. The database enforces the same pattern (migration 0229).
 *    Scorecard METRIC keys are a different thing and are never listed here.
 *  - A label is the user's own words, at most 120 characters. It goes through the same shared word-and-shape
 *    check that memories use (mine/memory-text.ts `memoryRefusal`), so a criterion about age, gender, religion,
 *    caste, accent, health, family, a contact detail or a secret is refused BEFORE any review.
 *  - One current review per candidate: a re-review supersedes the previous one, so it must carry the UNION of
 *    the criteria already stored and the criteria now asked (`unionCriteria`), or the older answers would be lost.
 */

import { sha256Hex } from '../canonical.js';
import { cleanLine, memoryRefusal, type HikuMemoryRefusal } from '../mine/memory-text.js';
import { CLOSED_CRITERION_KEYS, CRITERION_KEY_RE, type ClosedCriterionKey } from './schema.js';
import { foldText } from './text.js';

export const CRITERION_LABEL_MAX = 120;
/** A request may ask at most this many criteria (design A2: `criteria: 0..8`). */
export const MAX_CRITERIA_ASKED = 8;
/** A review may carry at most this many (the database allows 16 in `criteria_seen`). */
export const MAX_CRITERIA_TOTAL = 16;

export interface Criterion {
  key: string;
  label: string;
}

export const CLOSED_CRITERION_LABELS: Readonly<Record<ClosedCriterionKey, string>> = Object.freeze({
  notice_ready_to_join: 'Ready to join (notice period)',
  compensation_negotiable: 'Pay is negotiable',
  night_shift_ok: 'Okay with night shifts',
  domain_relevance: 'Relevant domain experience',
});

export function isClosedCriterionKey(key: string): key is ClosedCriterionKey {
  return (CLOSED_CRITERION_KEYS as readonly string[]).includes(key);
}

/** `custom:` and the first 12 hex characters of the sha256 of the folded label. */
export function criterionKeyFor(label: string): string {
  return `custom:${sha256Hex(foldText(label)).slice(0, 12)}`;
}

export type CriterionParse =
  | { ok: true; criterion: Criterion }
  | { ok: false; code: 'invalid' | 'empty' | 'too_long' | 'bad_key' }
  /** `refusal` says which kind of text it was (protected, secret, health or contact). Never the text. */
  | { ok: false; code: 'refused'; refusal: HikuMemoryRefusal };

/**
 * One criterion from untrusted input: `{ key?, label? }`. A closed `key` may come with the user's own wording
 * (or none: the default wording is used); without a key the label makes a custom key. A `custom:` key is only
 * accepted when it is the key its label makes.
 */
export function parseCriterion(input: unknown): CriterionParse {
  if (!input || typeof input !== 'object' || Array.isArray(input)) return { ok: false, code: 'invalid' };
  const v = input as Record<string, unknown>;
  if (Object.keys(v).some((k) => k !== 'key' && k !== 'label')) return { ok: false, code: 'invalid' };
  if (v.key !== undefined && typeof v.key !== 'string') return { ok: false, code: 'invalid' };
  if (v.label !== undefined && typeof v.label !== 'string') return { ok: false, code: 'invalid' };
  const key = v.key as string | undefined;
  const rawLabel = v.label as string | undefined;
  if (rawLabel !== undefined && rawLabel.length > CRITERION_LABEL_MAX * 4) return { ok: false, code: 'too_long' };

  let label = rawLabel === undefined ? '' : cleanLine(rawLabel, CRITERION_LABEL_MAX + 1);
  if (label.length > CRITERION_LABEL_MAX) return { ok: false, code: 'too_long' };
  if (key !== undefined && !CRITERION_KEY_RE.test(key)) return { ok: false, code: 'bad_key' };
  if (key !== undefined && isClosedCriterionKey(key) && label === '') label = CLOSED_CRITERION_LABELS[key];
  if (label === '') return { ok: false, code: 'empty' };

  const refusal = memoryRefusal(label);
  if (refusal) return { ok: false, code: 'refused', refusal };

  if (key === undefined) return { ok: true, criterion: { key: criterionKeyFor(label), label } };
  if (isClosedCriterionKey(key)) return { ok: true, criterion: { key, label } };
  return key === criterionKeyFor(label) ? { ok: true, criterion: { key, label } } : { ok: false, code: 'bad_key' };
}

export type CriteriaParse =
  | { ok: true; criteria: Criterion[] }
  | { ok: false; code: 'invalid' | 'too_many'; index?: number }
  | { ok: false; code: 'empty' | 'too_long' | 'bad_key'; index: number }
  | { ok: false; code: 'refused'; index: number; refusal: HikuMemoryRefusal };

/** The criteria of one request: at most 8, each checked, the same key twice counted once (the first wording stays). */
export function parseCriteria(input: unknown, max: number = MAX_CRITERIA_ASKED): CriteriaParse {
  if (input === undefined || input === null) return { ok: true, criteria: [] };
  if (!Array.isArray(input)) return { ok: false, code: 'invalid' };
  if (input.length > max) return { ok: false, code: 'too_many' };
  const out: Criterion[] = [];
  const seen = new Set<string>();
  for (const [index, item] of input.entries()) {
    const r = parseCriterion(item);
    if (!r.ok) return r.code === 'refused' ? { ok: false, code: 'refused', index, refusal: r.refusal } : r.code === 'invalid' ? { ok: false, code: 'invalid', index } : { ok: false, code: r.code, index };
    if (seen.has(r.criterion.key)) continue;
    seen.add(r.criterion.key);
    out.push(r.criterion);
  }
  return { ok: true, criteria: out };
}

/**
 * The criteria a re-review must carry: everything already stored, then what is now asked. The same key keeps
 * one entry (the stored place, the newly asked wording). More than 16 in all is refused: the review would not
 * fit the database's list.
 */
export function unionCriteria(stored: readonly Criterion[], asked: readonly Criterion[]): { ok: true; criteria: Criterion[] } | { ok: false; code: 'too_many_criteria' } {
  const byKey = new Map<string, Criterion>();
  for (const c of stored) byKey.set(c.key, { key: c.key, label: c.label });
  for (const c of asked) byKey.set(c.key, { key: c.key, label: c.label });
  if (byKey.size > MAX_CRITERIA_TOTAL) return { ok: false, code: 'too_many_criteria' };
  return { ok: true, criteria: [...byKey.values()] };
}

/** The keys asked that a stored review does not cover. */
export function missingCriterionKeys(storedKeys: readonly string[], askedKeys: readonly string[]): string[] {
  const have = new Set(storedKeys);
  return [...new Set(askedKeys)].filter((k) => !have.has(k));
}
