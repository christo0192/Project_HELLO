/**
 * M058: banding (banding.ts): mid-rank percentiles in integers, relative / pooled / fixed, and the stability margin.
 */
import { describe, expect, it } from 'vitest';
import {
  bandGroup,
  bandRole,
  bandWithMargin,
  rankValue,
  RELATIVE_KEEP_MIN,
  RELATIVE_MIN,
  type Band,
  type BandMember,
  type BandResult,
  type BandVersion,
  type StoredBand,
} from '../banding.js';

/** Distinct scores spread evenly over [lo, hi]. */
function spread(n: number, lo = 0, hi = 2, prefix = 'm'): BandMember[] {
  return Array.from({ length: n }, (_, i) => ({
    key: `${prefix}${String(i).padStart(3, '0')}`,
    score: n === 1 ? lo : lo + ((hi - lo) * i) / (n - 1),
    stored: null,
  }));
}

const counts = (r: Map<string, BandResult>, keys?: readonly string[]) => {
  const out: Record<Band, number> = { high: 0, medium: 0, low: 0 };
  for (const [k, v] of r) if (!keys || keys.includes(k)) out[v.band] += 1;
  return out;
};

const withStored = (members: BandMember[], prior: Map<string, BandResult>): BandMember[] =>
  members.map((m) => {
    const p = prior.get(m.key);
    return { ...m, stored: p ? ({ band: p.band, basis: p.basis } as StoredBand) : null };
  });

describe('rank value and mid-rank', () => {
  it('rounds to the stored 4 decimal places', () => {
    expect(rankValue(1.86704)).toBe(18670);
    expect(rankValue(-1.0353)).toBe(-10353);
    expect(rankValue(0.1 + 0.2)).toBe(3000);
  });

  it('ties share one mid-rank; all equal is Medium', () => {
    const members = spread(30).map((m, i) => ({ ...m, score: i < 10 ? 0.5 : m.score }));
    const r = bandGroup(members);
    const tied = members.slice(0, 10).map((m) => r.get(m.key)!);
    expect(new Set(tied.map((t) => t.percentile))).toEqual(new Set([Math.round((10 / 60) * 10000) / 10000]));
    const same = bandGroup(spread(40).map((m) => ({ ...m, score: 1 })));
    expect(counts(same)).toEqual({ high: 0, medium: 40, low: 0 });
    expect([...same.values()][0]!.percentile).toBe(0.5);
  });

  it('100 distinct members: exactly 30 High, 40 Medium, 30 Low; 30 members: 9 / 12 / 9', () => {
    expect(counts(bandGroup(spread(100)))).toEqual({ high: 30, medium: 40, low: 30 });
    expect(counts(bandGroup(spread(30)))).toEqual({ high: 9, medium: 12, low: 9 });
  });
});

describe('relative and fixed', () => {
  it('exactly 30 members is relative; 29 alone in the role is fixed', () => {
    const at30 = bandGroup(spread(RELATIVE_MIN));
    expect(new Set([...at30.values()].map((v) => v.basis))).toEqual(new Set(['relative']));
    expect([...at30.values()][0]!.referenceSize).toBe(30);
    const at29 = bandGroup(spread(29));
    expect(new Set([...at29.values()].map((v) => v.basis))).toEqual(new Set(['fixed']));
    expect([...at29.values()].every((v) => v.percentile === null && v.referenceSize === 29)).toBe(true);
  });

  it.each([
    [1.2337, 'high'], [1.2336, 'medium'], [0.8696, 'medium'], [0.8695, 'low'], [1.9665, 'high'], [-1.0353, 'low'],
  ] as Array<[number, Band]>)('fixed cut-offs: %d is %s', (score, band) => {
    expect(bandGroup([{ key: 'x', score, stored: null }]).get('x')).toEqual({ band, basis: 'fixed', percentile: null, referenceSize: 1 });
  });
});

describe('the stability margin', () => {
  // p = (2 * below + equal) / (2 * n): with n = 100 and equal = 2, p = (below + 1) / 100 exactly.
  const at = (pct: number) => ({ below: pct - 1, equal: 2, n: 100 });
  const justUnder = (pct: number) => ({ below: pct - 1, equal: 1, n: 100 }); // p = pct/100 - 0.005

  it('stored High stays High down to 0.65, then the plain band applies', () => {
    expect(bandWithMargin(at(65), 'high')).toBe('high');
    expect(bandWithMargin(justUnder(65), 'high')).toBe('medium');
    expect(bandWithMargin(at(69), null)).toBe('medium');
  });

  it('stored Low stays Low below 0.35, then the plain band applies', () => {
    expect(bandWithMargin(justUnder(35), 'low')).toBe('low');
    expect(bandWithMargin(at(35), 'low')).toBe('medium');
    expect(bandWithMargin(at(31), null)).toBe('medium');
  });

  it('stored Medium moves to High only at 0.75 and to Low only below 0.25', () => {
    expect(bandWithMargin(justUnder(75), 'medium')).toBe('medium');
    expect(bandWithMargin(at(75), 'medium')).toBe('high');
    expect(bandWithMargin(at(25), 'medium')).toBe('medium');
    expect(bandWithMargin(justUnder(25), 'medium')).toBe('low');
    expect(bandWithMargin(at(70), null)).toBe('high');
    expect(bandWithMargin(justUnder(30), null)).toBe('low');
  });

  it('a jump across two bands always applies', () => {
    expect(bandWithMargin(justUnder(30), 'high')).toBe('low');
    expect(bandWithMargin(at(70), 'low')).toBe('high');
  });

  it('applies through bandRole when the same assessment has a stored band; a re-score (no stored row) bands fresh', () => {
    // below = 19, n = 30: p = 39 / 60 = 0.65, plainly Medium.
    const members = spread(30);
    const k = members[19]!.key;
    expect(bandGroup(members).get(k)!.band).toBe('medium');
    const kept = bandGroup(members.map((m) => (m.key === k ? { ...m, stored: { band: 'high', basis: 'relative' } as StoredBand } : m)));
    expect(kept.get(k)).toMatchObject({ band: 'high', basis: 'relative', percentile: 0.65 });
  });

  it('fixed to relative (the group reaches 30): the margin applies against the stored fixed band', () => {
    const members = spread(29, 0, 2);
    const before = bandGroup(members);
    expect([...before.values()].every((v) => v.basis === 'fixed')).toBe(true);
    const k = members[19]!.key;
    const grown = [...members, { key: 'zzz', score: 5, stored: null }];
    const plain = bandGroup(grown).get(k)!;
    expect(plain).toMatchObject({ basis: 'relative', band: 'medium' }); // below 19 of 30: p = 0.65
    const marked = bandGroup(grown.map((m) => (m.key === k ? { ...m, stored: { band: 'high', basis: 'fixed' } as StoredBand } : m)));
    expect(marked.get(k)).toMatchObject({ basis: 'relative', band: 'high' });
  });
});

describe('pooled (a small version of a role with more versions)', () => {
  const OLD: BandVersion = { versionId: 'v6', versionNo: 6, members: spread(60, 0, 2, 'old') };
  /** The new version: the same spread of scores, every one 0.5 lower (an instruction edit that scores lower). */
  const shifted = (n: number): BandVersion => ({ versionId: 'v7', versionNo: 7, members: spread(n, -0.5, 1.5, 'new') });

  it.each([8, 29])('a shifted new version of %i is centred on its own median: its best is High, its worst Low', (n) => {
    const r = bandRole([OLD, shifted(n)]);
    const mine = shifted(n).members.map((m) => r.get(m.key)!);
    expect(new Set(mine.map((v) => v.basis))).toEqual(new Set(['pooled']));
    expect(mine.every((v) => v.referenceSize === n + 60 && v.percentile !== null)).toBe(true);
    expect(mine[mine.length - 1]!.band).toBe('high');
    expect(mine[0]!.band).toBe('low');
    const c = counts(r, shifted(n).members.map((m) => m.key));
    // Centred, the shift is gone: about 30 / 40 / 30 of the new version's own members.
    expect(Math.abs(c.high - c.low)).toBeLessThanOrEqual(1);
    expect(c.high).toBeGreaterThanOrEqual(Math.floor(n * 0.25));
    // The old version (60) bands on its own.
    expect(r.get(OLD.members[0]!.key)!.basis).toBe('relative');
  });

  it('a new version of 5 (under 8) is centred on the nearest lower version of 8 or more: treated as that distribution', () => {
    const r = bandRole([OLD, shifted(5)]);
    const mine = shifted(5).members.map((m) => r.get(m.key)!);
    expect(new Set(mine.map((v) => v.basis))).toEqual(new Set(['pooled']));
    expect(mine.every((v) => v.referenceSize === 65)).toBe(true);
    // Not centred on its own five: the 0.5 shift stays, so its own median member (0.5) ranks low among the old
    // version's (centred on its own five it would sit at the middle, Medium).
    expect(mine[2]!.band).toBe('low');
    expect(mine[0]!.band).toBe('low');
  });

  it('pools whole versions, nearest lower version number first, until 30', () => {
    const v3: BandVersion = { versionId: 'v3', versionNo: 3, members: spread(40, 0, 2, 'v3_') };
    const v5: BandVersion = { versionId: 'v5', versionNo: 5, members: spread(20, 0, 2, 'v5_') };
    const v6: BandVersion = { versionId: 'v6', versionNo: 6, members: spread(5, 0, 2, 'v6_') };
    const v7: BandVersion = { versionId: 'v7', versionNo: 7, members: spread(6, 0, 2, 'v7_') };
    const r = bandRole([v3, v5, v6, v7]);
    expect(r.get('v7_000')!.referenceSize).toBe(6 + 5 + 20); // v7, then v6, then v5: 31
    expect(r.get('v6_000')!.referenceSize).toBe(5 + 20 + 40); // v6, then v5, then v3: every lower version before a higher
    expect(r.get('v5_000')!.referenceSize).toBe(20 + 40); // v5, then v3: 60
    expect(r.get('v3_000')!.basis).toBe('relative');
    // The lowest version has no lower one: it pools the nearest higher.
    const low = bandRole([
      { versionId: 'v1', versionNo: 1, members: spread(5, 0, 2, 'v1_') },
      { versionId: 'v2', versionNo: 2, members: spread(40, 0, 2, 'v2_') },
      { versionId: 'v9', versionNo: 9, members: spread(40, 0, 2, 'v9_') },
    ]);
    expect(low.get('v1_000')).toMatchObject({ basis: 'pooled', referenceSize: 45 });
  });

  it('the whole role under 30 is fixed', () => {
    const r = bandRole([{ versionId: 'a', versionNo: 1, members: spread(10, 0, 2, 'a') }, { versionId: 'b', versionNo: 2, members: spread(19, 0, 2, 'b') }]);
    expect(new Set([...r.values()].map((v) => v.basis))).toEqual(new Set(['fixed']));
    expect([...r.values()].every((v) => v.referenceSize === 29)).toBe(true);
  });

  it('29 to 30 members changes no tag inside the margin', () => {
    const twin = (n: number, extra: BandMember[] = []): BandVersion => ({ versionId: 'v7', versionNo: 7, members: [...spread(n, 0, 2, 'new'), ...extra] });
    const sixes: BandVersion = { versionId: 'v6', versionNo: 6, members: spread(29, 0, 2, 'old') };
    const before = bandRole([sixes, twin(29)]);
    expect(before.get('new000')!.basis).toBe('pooled');
    for (const added of [-1, 1.0001, 3]) {
      const grown = twin(29, [{ key: 'added', score: added, stored: null }]);
      const after = bandRole([sixes, { ...grown, members: withStored(grown.members, before) }]);
      expect(after.get('new000')!.basis).toBe('relative');
      const changed = spread(29, 0, 2, 'new').filter((m) => after.get(m.key)!.band !== before.get(m.key)!.band);
      expect(changed.map((m) => m.key), String(added)).toEqual([]);
    }
  });

  it('30 to 29 (one blocked or under a data request) stays relative and changes no tag; relative holds down to 25', () => {
    const members = spread(30);
    const before = bandGroup(members);
    for (let drop = 0; drop < 30; drop += 1) {
      const fewer = withStored(members.filter((_, i) => i !== drop), before);
      const after = bandGroup(fewer);
      expect([...after.values()].every((v) => v.basis === 'relative')).toBe(true);
      expect(fewer.filter((m) => after.get(m.key)!.band !== before.get(m.key)!.band).map((m) => m.key), `drop ${drop}`).toEqual([]);
    }
    const keep = withStored(members.slice(0, RELATIVE_KEEP_MIN), before);
    expect([...bandGroup(keep).values()].every((v) => v.basis === 'relative')).toBe(true);
    const under = withStored(members.slice(0, RELATIVE_KEEP_MIN - 1), before);
    expect([...bandGroup(under).values()].every((v) => v.basis === 'fixed')).toBe(true);
  });
});
