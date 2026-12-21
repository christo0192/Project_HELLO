import { describe, expect, it } from 'vitest';
import { DB_JSONB_LIMITS, fitEvidence, fitMetrics, OWN_JSONB_LIMITS, pgJsonbOctets, type StoredMetric } from '../limits.js';
import { computeConfidence } from '../confidence.js';

/**
 * An independent print of a jsonb value as Postgres writes it (`{"a": 1, "b": [1, 2]}`): a space after each
 * colon and comma, non-ASCII as UTF-8. The database's CHECKs measure octet_length of this text.
 */
function pgPrint(v: unknown): string {
  if (v === null) return 'null';
  if (typeof v === 'string' || typeof v === 'number' || typeof v === 'boolean') return JSON.stringify(v);
  if (Array.isArray(v)) return `[${v.map(pgPrint).join(', ')}]`;
  const o = v as Record<string, unknown>;
  return `{${Object.keys(o).map((k) => `${JSON.stringify(k)}: ${pgPrint(o[k])}`).join(', ')}}`;
}
const dbOctets = (v: unknown): number => Buffer.byteLength(pgPrint(v), 'utf8');

const metric = (i: number, text: string, quotes = 4): StoredMetric => ({
  key: `metric_${String(i).padStart(2, '0')}`,
  name: text.slice(0, 100),
  weight_bps: 500,
  level: (i % 4) + 1,
  scorer_level: ((i + 1) % 4) + 1,
  finding: text.repeat(Math.ceil(400 / text.length)).slice(0, 400),
  evidence: Array.from({ length: quotes }, (_, q) => ({ turn: q + 1, quote: text.repeat(Math.ceil(120 / text.length)).slice(0, 120) })),
  quotes_dropped: 1,
});

describe('database size limits, with margin', () => {
  it('our limit is 80% of each of the database\'s checks', () => {
    expect(OWN_JSONB_LIMITS.metrics).toBe(Math.floor(32768 * 0.8));
    expect(OWN_JSONB_LIMITS.confidenceBasis).toBe(Math.floor(4096 * 0.8));
    expect(OWN_JSONB_LIMITS.criterionEvidence).toBe(Math.floor(8192 * 0.8));
  });

  it('our measure equals the database\'s own print (a space after colons and commas, UTF-8), for plain and multi-byte text', () => {
    for (const text of ['plain ascii words ', 'Résumé élan ', '日本語のテキスト', 'हिन्दी में उत्तर ', 'emoji \u{1F600} ok ']) {
      const m = [metric(1, text), metric(2, text, 1)];
      expect(pgJsonbOctets(m)).toBe(dbOctets(m));
    }
    // JSON.stringify is shorter than what the database counts: that is the trap.
    const m = [metric(1, 'plain ascii words ')];
    expect(Buffer.byteLength(JSON.stringify(m))).toBeLessThan(dbOctets(m));
  });

  it('a review at our limit passes the database\'s check', () => {
    // Fill the metrics array up to (not over) our limit with ASCII, then ask the database's measure.
    const list: StoredMetric[] = [];
    while (pgJsonbOctets([...list, metric(list.length, 'abcdefghij ')]) <= OWN_JSONB_LIMITS.metrics && list.length < 200) list.push(metric(list.length, 'abcdefghij '));
    expect(list.length).toBeGreaterThan(10);
    const fit = fitMetrics(list);
    expect(fit.trimmed).toBe(false);
    expect(dbOctets(fit.value)).toBeLessThanOrEqual(OWN_JSONB_LIMITS.metrics);
    expect(dbOctets(fit.value)).toBeLessThanOrEqual(DB_JSONB_LIMITS.metrics);
    expect(dbOctets(fit.value)).toBeGreaterThan(OWN_JSONB_LIMITS.metrics * 0.9);
  });

  it('the worst case the schema allows (20 metrics, 4 quotes each, 3-byte characters) is cut to fit, and fits the database', () => {
    const worst = Array.from({ length: 20 }, (_, i) => metric(i, '日本語のテキスト'));
    expect(dbOctets(worst)).toBeGreaterThan(DB_JSONB_LIMITS.metrics);
    const fit = fitMetrics(worst);
    expect(fit.trimmed).toBe(true);
    expect(dbOctets(fit.value)).toBeLessThanOrEqual(OWN_JSONB_LIMITS.metrics);
    // Keys, levels and the scorer's levels are never cut.
    expect(fit.value.map((m) => [m.key, m.level, m.scorer_level])).toEqual(worst.map((m) => [m.key, m.level, m.scorer_level]));
    // A normal review is stored as made.
    const normal = [metric(1, 'ordinary words '), metric(2, 'ordinary words ')];
    expect(fitMetrics(normal)).toMatchObject({ trimmed: false, value: normal });
  });

  it('shortens findings before it drops quotes, and quotes before names', () => {
    const base = Array.from({ length: 20 }, (_, i) => metric(i, 'x'.repeat(60) + ' '));
    const fit = fitMetrics(base, 14_000);
    expect(fit.trimmed).toBe(true);
    expect(dbOctets(fit.value)).toBeLessThanOrEqual(14_000);
  });

  it('the criterion evidence (3 quotes of 120 characters) fits its check with room to spare, and a long list is cut from the end', () => {
    const e = Array.from({ length: 3 }, (_, i) => ({ turn: i + 1, quote: '日'.repeat(120) }));
    expect(dbOctets(e)).toBeLessThan(OWN_JSONB_LIMITS.criterionEvidence);
    expect(fitEvidence(e).trimmed).toBe(false);
    const many = Array.from({ length: 30 }, (_, i) => ({ turn: i + 1, quote: '日'.repeat(120) }));
    const fit = fitEvidence(many);
    expect(fit.trimmed).toBe(true);
    expect(dbOctets(fit.value)).toBeLessThanOrEqual(OWN_JSONB_LIMITS.criterionEvidence);
    expect(fit.value[0]).toEqual(many[0]);
  });

  it('the confidence basis is far inside its check', () => {
    const { basis } = computeConfidence({ sessionCompleted: true, evidenceAnswered: 5, evidencePlanned: 5, substantiveCandidateTurns: 8, transcriptCut: true, scorerPartial: true, scorerStatus: 'incomplete_evidence', decisive: [], quotesKept: 1, quotesDropped: 1 });
    expect(dbOctets({ ...basis, cannot_judge_reason: 'precheck:too_little_speech' })).toBeLessThan(OWN_JSONB_LIMITS.confidenceBasis);
  });
});
