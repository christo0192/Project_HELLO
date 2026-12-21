/**
 * Ask Hiku's own review (M047 S3): the database's size limits, and keeping inside them WITH MARGIN. Pure.
 *
 * Migration 0229 checks jsonb sizes as `octet_length(x::text)`. Postgres prints jsonb with a space after every
 * colon and comma, and keeps non-ASCII characters as UTF-8, so the stored text is longer than `JSON.stringify`
 * and a character can be up to four bytes. `pgJsonbOctets` (pg-limits.ts, written for the Hiku tables) counts
 * exactly that. On top of it our own limits are 80% of the database's, so a review the API accepts is never
 * refused by the database, even if the printing differs a little in some corner.
 */

import { pgJsonbOctets } from '../pg-limits.js';
import { sliceCodePoints } from './text.js';

/** The CHECK limits of migration 0229 (octets of `x::text`). */
export const DB_JSONB_LIMITS = Object.freeze({
  metrics: 32_768,
  confidenceBasis: 4_096,
  criterionEvidence: 8_192,
});

/** Our own limits: 80% of the database's. */
export const OWN_JSONB_LIMITS = Object.freeze({
  metrics: Math.floor(DB_JSONB_LIMITS.metrics * 0.8),
  confidenceBasis: Math.floor(DB_JSONB_LIMITS.confidenceBasis * 0.8),
  criterionEvidence: Math.floor(DB_JSONB_LIMITS.criterionEvidence * 0.8),
});

/** The `char_length` CHECKs of the same migration (the database counts characters, not bytes). */
export const DB_TEXT_LIMITS = Object.freeze({ summary: 600, criterionLabel: 120, criterionFinding: 300, model: 100, effort: 20 });

export { pgJsonbOctets };

/** One metric as stored in the review's `metrics` array. */
export interface StoredMetric {
  key: string;
  name: string;
  weight_bps: number;
  level: number | null;
  scorer_level: number | null;
  finding: string;
  evidence: Array<{ turn: number; quote: string }>;
  quotes_dropped: number;
}

export interface FitResult<T> {
  value: T;
  /** True when something had to be cut to fit. */
  trimmed: boolean;
  octets: number;
}

/**
 * The metrics array cut, step by step, until it fits `limit` octets: findings shortened, then fewer quotes per
 * metric, then no findings, then no quotes, then shorter names. The first step that fits wins, so a normal
 * review is stored exactly as it was made.
 */
export function fitMetrics(metrics: readonly StoredMetric[], limit: number = OWN_JSONB_LIMITS.metrics): FitResult<StoredMetric[]> {
  const steps: Array<(m: StoredMetric) => StoredMetric> = [
    (m) => m,
    (m) => ({ ...m, finding: sliceCodePoints(m.finding, 200) }),
    (m) => ({ ...m, finding: sliceCodePoints(m.finding, 120), evidence: m.evidence.slice(0, 2) }),
    (m) => ({ ...m, finding: sliceCodePoints(m.finding, 60), evidence: m.evidence.slice(0, 1) }),
    (m) => ({ ...m, finding: '', evidence: m.evidence.slice(0, 1).map((e) => ({ turn: e.turn, quote: sliceCodePoints(e.quote, 60) })) }),
    (m) => ({ ...m, name: sliceCodePoints(m.name, 40), finding: '', evidence: [] }),
  ];
  let last: StoredMetric[] = [...metrics];
  let octets = pgJsonbOctets(last);
  for (const [i, step] of steps.entries()) {
    last = metrics.map(step);
    octets = pgJsonbOctets(last);
    if (octets <= limit) return { value: last, trimmed: i > 0, octets };
  }
  return { value: last, trimmed: true, octets };
}

/** A list of quotes cut from the end until it fits. */
export function fitEvidence<T extends { turn: number; quote: string }>(evidence: readonly T[], limit: number = OWN_JSONB_LIMITS.criterionEvidence): FitResult<T[]> {
  let list = [...evidence];
  let octets = pgJsonbOctets(list);
  let trimmed = false;
  while (octets > limit && list.length > 0) {
    list = list.slice(0, -1);
    octets = pgJsonbOctets(list);
    trimmed = true;
  }
  return { value: list, trimmed, octets };
}
