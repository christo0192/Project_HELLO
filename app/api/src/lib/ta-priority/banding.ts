/**
 * lib/ta-priority/banding.ts — High / Medium / Low from a candidate's rank among comparable candidates
 * (pure, no I/O; M058 design D as amended by ruling B2).
 *
 * REFERENCE GROUP. Every applicable candidate (eligibility.ts) of the same role scored on the same
 * scorecard version, whatever the TA decided (pending, accepted, rejected, untracked). Any scorecard save
 * makes a new version, so candidates scored after an instruction edit form their own group.
 *
 * RANK VALUE. r = the score rounded to 4 decimal places, held as an integer number of ten-thousandths, so
 * ties are exact and every comparison below is integer arithmetic (no float doubt at a cut-off).
 *
 * PERCENTILE. Mid-rank p = (below + equal / 2) / N, where `equal` includes the candidate. Compared in
 * integers: p >= k/100  <=>  100 * (2 * below + equal) >= 2 * k * N.
 *
 * BASIS.
 *   relative  the version group has N >= 30 (or has been relative and still has N >= 25): High if
 *             p >= 0.70, Low if p < 0.30, else Medium.
 *   pooled    a smaller version group is pooled with the same role's other versions, nearest lower version
 *             number first (then nearest higher), whole versions at a time, until the pool holds 30 or no
 *             version is left. Every member is centred on its own version's median rank value; a version
 *             with fewer than 8 members is centred on the median of the nearest lower version that has 8
 *             (then the nearest higher; else its own), i.e. treated as the same distribution until it has 8
 *             of its own. p is the mid-rank of the centred value in the pool; bands as relative.
 *   fixed     only when the role's whole pool is under 30: the model's fixed cut-offs on r.
 *
 * STABILITY (hysteresis). When the same (candidate, assessment) already has a stored band and the new basis
 * is relative or pooled, a margin of 0.05 applies: stored High stays High unless p < 0.65; stored Low stays
 * Low unless p >= 0.35; stored Medium moves to High only at p >= 0.75 and to Low only at p < 0.25. Outside
 * the margin the plain relative band applies (so a two-band jump always applies). Fixed needs no margin:
 * one assessment's score never changes.
 */
import { TA_PRIORITY_MODEL_V1, type TaPriorityModel } from './model.js';

export const TA_PRIORITY_BANDS = ['high', 'medium', 'low'] as const;
export type Band = (typeof TA_PRIORITY_BANDS)[number];
export const TA_PRIORITY_BASES = ['relative', 'pooled', 'fixed'] as const;
export type Basis = (typeof TA_PRIORITY_BASES)[number];

/** A version group of at least this many members bands on its own (relative). */
export const RELATIVE_MIN = 30;
/** A version group that has been relative stays relative down to this many members. */
export const RELATIVE_KEEP_MIN = 25;
/** A version needs this many members to be centred on its own median. */
export const MEDIAN_MIN = 8;

/** Percent thresholds (hundredths). */
const HIGH_AT = 70;
const LOW_BELOW = 30;
const MARGIN = 5;

export function isBand(value: unknown): value is Band {
  return typeof value === 'string' && (TA_PRIORITY_BANDS as readonly string[]).includes(value);
}

export function isBasis(value: unknown): value is Basis {
  return typeof value === 'string' && (TA_PRIORITY_BASES as readonly string[]).includes(value);
}

export interface StoredBand {
  band: Band;
  basis: Basis;
}

export interface BandMember {
  /** Any key unique inside the role (the worker uses the candidate id). */
  key: string;
  /** The raw, unrounded score from the formula. */
  score: number;
  /** The stored row for the SAME (candidate, assessment), or null (none, or a re-score). */
  stored: StoredBand | null;
}

export interface BandVersion {
  versionId: string;
  /** role_scorecard_versions.version; null sorts lowest. */
  versionNo: number | null;
  members: BandMember[];
}

export interface BandResult {
  band: Band;
  basis: Basis;
  /** Mid-rank in the reference group, 4 dp; null for fixed. */
  percentile: number | null;
  /** The number of candidates the band was ranked against (own group, or the pool). */
  referenceSize: number;
}

/** The score as the stored numeric(7,4): an integer number of ten-thousandths. */
export function rankValue(score: number): number {
  return Math.round(score * 10000);
}

interface Position {
  below: number;
  equal: number;
  n: number;
}

/** 100 * p >= k, in integers. */
function pAtLeast(pos: Position, k: number): boolean {
  return 100 * (2 * pos.below + pos.equal) >= 2 * k * pos.n;
}

function relativeBand(pos: Position): Band {
  if (pAtLeast(pos, HIGH_AT)) return 'high';
  if (!pAtLeast(pos, LOW_BELOW)) return 'low';
  return 'medium';
}

/** The band with the stability margin against a stored band (relative or pooled only). */
export function bandWithMargin(pos: Position, stored: Band | null): Band {
  const plain = relativeBand(pos);
  if (stored === null) return plain;
  if (stored === 'high') return pAtLeast(pos, HIGH_AT - MARGIN) ? 'high' : plain;
  if (stored === 'low') return pAtLeast(pos, LOW_BELOW + MARGIN) ? plain : 'low';
  // stored medium
  if (pAtLeast(pos, HIGH_AT + MARGIN)) return 'high';
  if (!pAtLeast(pos, LOW_BELOW - MARGIN)) return 'low';
  return 'medium';
}

function percentileOf(pos: Position): number {
  return Math.round(((2 * pos.below + pos.equal) / (2 * pos.n)) * 10000) / 10000;
}

/** Mid-rank positions of each value inside `values` (integers). */
function positions(values: readonly number[]): Map<number, Position> {
  const sorted = [...values].sort((a, b) => a - b);
  const out = new Map<number, Position>();
  const n = sorted.length;
  let i = 0;
  while (i < n) {
    let j = i;
    while (j < n && sorted[j] === sorted[i]) j += 1;
    out.set(sorted[i], { below: i, equal: j - i, n });
    i = j;
  }
  return out;
}

/** Twice the median of integers (an integer even when the count is even). */
function twiceMedian(values: readonly number[]): number {
  const sorted = [...values].sort((a, b) => a - b);
  const n = sorted.length;
  if (n === 0) return 0;
  return n % 2 === 1 ? 2 * sorted[(n - 1) / 2] : sorted[n / 2 - 1] + sorted[n / 2];
}

function fixedBand(r: number, model: TaPriorityModel): Band {
  if (r >= rankValue(model.band_high_at_or_above)) return 'high';
  if (r < rankValue(model.band_low_below)) return 'low';
  return 'medium';
}

function versionOrder(no: number | null): number {
  return typeof no === 'number' && Number.isFinite(no) ? no : Number.NEGATIVE_INFINITY;
}

/**
 * The other versions of the role in pooling order for `own`: nearest lower version number first (descending),
 * then nearest higher (ascending). Ties on number keep the input order.
 */
function neighbours(own: BandVersion, all: readonly BandVersion[]): BandVersion[] {
  const ownNo = versionOrder(own.versionNo);
  const others = all.filter((v) => v !== own);
  const lower = others.filter((v) => versionOrder(v.versionNo) <= ownNo)
    .sort((a, b) => versionOrder(b.versionNo) - versionOrder(a.versionNo));
  const higher = others.filter((v) => versionOrder(v.versionNo) > ownNo)
    .sort((a, b) => versionOrder(a.versionNo) - versionOrder(b.versionNo));
  return [...lower, ...higher];
}

/** The doubled median a version is centred on (its own with MEDIAN_MIN members, else a neighbour's). */
function centreOf(version: BandVersion, all: readonly BandVersion[]): number {
  const own = version.members.map((m) => rankValue(m.score));
  if (own.length >= MEDIAN_MIN) return twiceMedian(own);
  const donor = neighbours(version, all).find((v) => v.members.length >= MEDIAN_MIN);
  return twiceMedian(donor ? donor.members.map((m) => rankValue(m.score)) : own);
}

/**
 * Bands every member of every version of ONE role. Returns one result per member key.
 */
export function bandRole(versions: readonly BandVersion[], model: TaPriorityModel = TA_PRIORITY_MODEL_V1): Map<string, BandResult> {
  const out = new Map<string, BandResult>();
  const live = versions.filter((v) => v.members.length > 0);
  const roleTotal = live.reduce((n, v) => n + v.members.length, 0);

  for (const version of live) {
    const n = version.members.length;
    const wasRelative = version.members.some((m) => m.stored?.basis === 'relative');
    const relative = n >= RELATIVE_MIN || (wasRelative && n >= RELATIVE_KEEP_MIN);

    if (relative) {
      const pos = positions(version.members.map((m) => rankValue(m.score)));
      for (const m of version.members) {
        const p = pos.get(rankValue(m.score)) as Position;
        out.set(m.key, {
          band: bandWithMargin(p, m.stored?.band ?? null),
          basis: 'relative',
          percentile: percentileOf(p),
          referenceSize: n,
        });
      }
      continue;
    }

    if (roleTotal < RELATIVE_MIN) {
      for (const m of version.members) {
        out.set(m.key, { band: fixedBand(rankValue(m.score), model), basis: 'fixed', percentile: null, referenceSize: roleTotal });
      }
      continue;
    }

    // Pooled: own version first, then whole neighbouring versions until the pool holds RELATIVE_MIN.
    const pool: BandVersion[] = [version];
    let size = n;
    for (const other of neighbours(version, live)) {
      if (size >= RELATIVE_MIN) break;
      pool.push(other);
      size += other.members.length;
    }
    const centred = (v: BandVersion): number[] => {
      const c = centreOf(v, live);
      return v.members.map((m) => 2 * rankValue(m.score) - c);
    };
    const values = pool.flatMap(centred);
    const pos = positions(values);
    const ownValues = centred(version);
    version.members.forEach((m, i) => {
      const p = pos.get(ownValues[i]) as Position;
      out.set(m.key, {
        band: bandWithMargin(p, m.stored?.band ?? null),
        basis: 'pooled',
        percentile: percentileOf(p),
        referenceSize: size,
      });
    });
  }
  return out;
}

/** One version group on its own (no other versions of the role): relative at 30+, else fixed. */
export function bandGroup(
  members: readonly BandMember[],
  model: TaPriorityModel = TA_PRIORITY_MODEL_V1,
): Map<string, BandResult> {
  return bandRole([{ versionId: 'only', versionNo: 0, members: [...members] }], model);
}
