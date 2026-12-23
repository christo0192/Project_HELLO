/**
 * M060: the reader of stored accent listening results (reader.ts): rows mapped, a non-ok row carries no score, an
 * `ok` row with no usable score is dropped, claim-only rows (no status) are ignored, a read error throws, ids are
 * read in batches; and the thirds at the two cut points.
 */
import { describe, expect, it } from 'vitest';
import { ACCENT_MODEL_VERSION, ACCENT_THIRD_CUTS, accentThird, readAccentScores, type AccentScoresReadClient } from '../reader.js';

// Compile-time only (type imports are erased): the house client and a plain SupabaseClient both fit, no cast.
type HouseClient = typeof import('../../supabase.js').supabase;
type PlainClient = import('@supabase/supabase-js').SupabaseClient;
const _house = (c: HouseClient): AccentScoresReadClient => c;
const _plain = (c: PlainClient): AccentScoresReadClient => c;
void _house;
void _plain;

const id = (n: number) => `0b600000-0000-4000-8000-${String(n).padStart(12, '0')}`;

function fakeClient(rows: Array<Record<string, unknown>>, options: { error?: boolean } = {}) {
  const reads: Array<{ table: string; columns: string; eq: [string, unknown]; ids: string[] }> = [];
  const client: AccentScoresReadClient = {
    from(table: string) {
      const read = { table, columns: '', eq: ['', null] as [string, unknown], ids: [] as string[] };
      const q = {
        select(columns: string) { read.columns = columns; return q; },
        eq(column: string, value: unknown) { read.eq = [column, value]; return q; },
        in(column: string, values: string[]) {
          read.ids = [...values];
          reads.push(read);
          if (column !== 'candidate_id') throw new Error('unexpected column');
          if (options.error) return Promise.resolve({ data: null, error: { code: 'XX000' } });
          return Promise.resolve({
            data: rows.filter((r) => values.includes(r.candidate_id as string) && r.model_version === read.eq[1]),
            error: null,
          });
        },
      };
      return q;
    },
  };
  return { client, reads };
}

const row = (n: number, extra: Record<string, unknown> = {}) => ({
  candidate_id: id(n), model_version: ACCENT_MODEL_VERSION, status: 'ok', score: 0.5, speech_seconds: 120, ...extra,
});

describe('readAccentScores', () => {
  it('maps the rows of the model version; non-ok rows carry no score', async () => {
    const { client, reads } = fakeClient([
      row(1, { score: '0.5312' }),
      row(2, { status: 'too_short', score: null, speech_seconds: '9.5' }),
      row(3, { status: 'unusable', score: 0.7, speech_seconds: null }),
      row(4, { status: 'failed', score: null }),
      row(5, { model_version: 'xlsr16-s2-p5-v0' }),
    ]);
    const out = await readAccentScores(client, [id(1), id(2), id(3), id(4), id(5), id(6), id(1)]);
    expect([...out.keys()]).toEqual([id(1), id(2), id(3), id(4)]);
    expect(out.get(id(1))).toEqual({ candidate_id: id(1), status: 'ok', score: 0.5312, speech_seconds: 120 });
    expect(out.get(id(2))).toEqual({ candidate_id: id(2), status: 'too_short', score: null, speech_seconds: 9.5 });
    expect(out.get(id(3))).toEqual({ candidate_id: id(3), status: 'unusable', score: null, speech_seconds: null });
    expect(out.get(id(4))!.score).toBeNull();
    expect(reads[0]).toMatchObject({ table: 'candidate_accent_scores', columns: 'candidate_id, status, score, speech_seconds', eq: ['model_version', ACCENT_MODEL_VERSION] });
  });

  it('drops an ok row without a usable score, a claim-only row and a row of an unknown status', async () => {
    const { client } = fakeClient([
      row(1, { score: null }), row(2, { score: 'not a number' }), row(3, { score: Number.NaN }),
      row(4, { status: null, score: null, speech_seconds: null }), row(5, { status: 'great' }),
    ]);
    const out = await readAccentScores(client, [1, 2, 3, 4, 5].map(id));
    expect(out.size).toBe(0);
  });

  it('no ids: no read', async () => {
    const { client, reads } = fakeClient([row(1)]);
    expect((await readAccentScores(client, [])).size).toBe(0);
    expect(reads).toEqual([]);
  });

  it('a read error throws a fixed code', async () => {
    const { client } = fakeClient([], { error: true });
    await expect(readAccentScores(client, [id(1)])).rejects.toThrow('accent_scores_read_failed');
  });

  it('reads the ids in batches, each id once', async () => {
    const ids = Array.from({ length: 450 }, (_, i) => id(i + 1));
    const { client, reads } = fakeClient(ids.map((_, i) => row(i + 1)));
    const out = await readAccentScores(client, [...ids, ...ids.slice(0, 10)]);
    expect(out.size).toBe(450);
    expect(reads.length).toBeGreaterThan(1);
    const seen = reads.flatMap((r) => r.ids);
    expect(seen.length).toBe(450);
    expect(new Set(seen).size).toBe(450);
    expect(reads.map((r) => r.ids.length)).toEqual([100, 100, 100, 100, 50]);
  });
});

describe('accentThird', () => {
  it('upper from the upper cut, lower below the lower cut, middle between', () => {
    expect(accentThird(ACCENT_THIRD_CUTS.upper)).toBe('upper');
    expect(accentThird(ACCENT_THIRD_CUTS.upper - 1e-9)).toBe('middle');
    expect(accentThird(ACCENT_THIRD_CUTS.lower)).toBe('middle');
    expect(accentThird(ACCENT_THIRD_CUTS.lower - 1e-9)).toBe('lower');
    expect(accentThird(0.9)).toBe('upper');
    expect(accentThird(-0.2)).toBe('lower');
    expect(ACCENT_THIRD_CUTS).toEqual({ lower: 0.4834, upper: 0.5163 });
  });
});
