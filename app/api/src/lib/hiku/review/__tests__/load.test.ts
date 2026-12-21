/**
 * The review loader against a fake of the tables, holding the values PRODUCTION stores (checked 2026-12-22):
 * a phone screening's session has mode `live` (never `phone`), its assessment has source `phone`, an R1
 * interview's assessment has source `r1`; a candidate can have well over a hundred unscored dial sessions.
 * The first real run refused every candidate as `not_phone` because the loader looked for mode `phone`.
 */
import { describe, expect, it } from 'vitest';
import type { SupabaseClient } from '@supabase/supabase-js';
import { createSupabaseReviewLoader } from '../load.js';

type Row = Record<string, unknown>;
const id = (n: number) => `00000000-0000-4000-8000-${String(n).padStart(12, '0')}`;

function fakeClient(tables: Record<string, Row[]>) {
  const reads: Array<{ table: string; columns: string }> = [];
  const from = (table: string) => {
    let rows = [...(tables[table] ?? [])];
    let max = Infinity;
    const keys: Array<{ col: string; ascending: boolean }> = [];
    const sorted = (): Row[] => (keys.length === 0 ? rows : [...rows].sort((a, b) => {
      for (const k of keys) {
        const c = String(a[k.col]) < String(b[k.col]) ? -1 : String(a[k.col]) > String(b[k.col]) ? 1 : 0;
        if (c !== 0) return k.ascending ? c : -c;
      }
      return 0;
    }));
    const q: Record<string, unknown> = {
      select(columns: string) { reads.push({ table, columns }); return q; },
      in(col: string, values: unknown[]) { rows = rows.filter((r) => values.includes(r[col])); return q; },
      eq(col: string, value: unknown) { rows = rows.filter((r) => r[col] === value); return q; },
      is(col: string, value: unknown) { rows = rows.filter((r) => (r[col] ?? null) === value); return q; },
      // Like PostgREST: the first order() is the first sort key, a later one only breaks its ties.
      order(col: string, o: { ascending: boolean }) { keys.push({ col, ascending: o.ascending }); return q; },
      limit(n: number) { max = n; return q; },
      range(a: number, b: number) { rows = sorted().slice(a, b + 1); keys.length = 0; return q; },
      // Only the selected columns come back, as from PostgREST: a column the loader forgets to select is absent.
      then(resolve: (v: { data: Row[]; error: null }) => unknown) {
        const cols = reads.at(-1)?.columns === '*' ? null : (reads.filter((r) => r.table === table).at(-1)?.columns ?? '').split(',').map((c) => c.trim());
        const data = sorted().slice(0, max).map((r) => (cols ? Object.fromEntries(cols.map((c) => [c, r[c]])) : r));
        return Promise.resolve({ data, error: null }).then(resolve);
      },
    };
    return q;
  };
  return { client: { from } as unknown as SupabaseClient, reads };
}

const METRIC = { id: 'm1', key: 'communication', name: 'Communication', instruction: 'How clearly they answer.', rubric: { 1: 'Poor', 2: 'Average', 3: 'Good', 4: 'Excellent' }, weightBps: 10000, displayOrder: 1 };

function world() {
  const phone = id(1), r1Latest = id(2), old5 = id(3), blocked = id(4), restricted = id(5), manyDials = id(6), rescored = id(7);
  const candidates: Row[] = [phone, r1Latest, old5, restricted, manyDials, rescored].map((c) => ({ id: c, decision_use_blocked_at: null, role_id: id(90), parsed: {} }));
  candidates.push({ id: blocked, decision_use_blocked_at: '2026-12-01T00:00:00Z', role_id: id(90), parsed: {} });
  const session = (sid: string, candidate: string, over: Row = {}): Row => ({ id: sid, candidate_id: candidate, mode: 'live', status: 'completed', interview_round_id: null, recording_egress_started_at_ms: 1_000, ...over });
  const assessment = (aid: string, sid: string, candidate: string, created: string, over: Row = {}): Row => ({
    id: aid, session_id: sid, candidate_id: candidate, created_at: created, source: 'phone', schema_version: 2, score_scale_max: 4, revision: 1, scorecard_version_id: id(80),
    metric_results: [{ configMetricId: 'm1', score: 3, rationale: 'Clear answers.', evidenceRefs: [], metric: METRIC }],
    recommendation: 'advance', overall_score: 70, scoring_status: 'complete', evidence_answered: 4, evidence_planned: 5, ...over,
  });
  const call_sessions: Row[] = [
    session(id(101), phone), session(id(102), r1Latest), session(id(103), r1Latest, { mode: 'browser', interview_round_id: id(70) }),
    session(id(104), old5), session(id(105), blocked), session(id(106), restricted), session(id(108), rescored),
    // 1,200 dials that were never scored, then the scored one: more sessions than any one read returns.
    ...Array.from({ length: 1_200 }, (_, i) => session(id(10_000 + i), manyDials)), session(id(107), manyDials),
  ];
  const assessments: Row[] = [
    assessment(id(201), id(101), phone, '2026-12-10T10:00:00Z'),
    // The R1 row is newer AND sorts first by id: only skipping `r1` finds the phone screening.
    assessment(id(203), id(102), r1Latest, '2026-12-10T10:00:00Z'),
    assessment(id(202), id(103), r1Latest, '2026-12-15T10:00:00Z', { source: 'r1' }),
    assessment(id(204), id(104), old5, '2026-12-10T10:00:00Z', { schema_version: 1, score_scale_max: 5 }),
    assessment(id(205), id(105), blocked, '2026-12-10T10:00:00Z'),
    assessment(id(206), id(106), restricted, '2026-12-10T10:00:00Z'),
    assessment(id(207), id(107), manyDials, '2026-12-10T10:00:00Z'),
    // A rescore: the NEWER row has the higher id, so id order alone would pick the old one.
    assessment(id(208), id(108), rescored, '2026-12-10T10:00:00Z'),
    assessment(id(209), id(108), rescored, '2026-12-12T10:00:00Z', { revision: 2 }),
  ];
  const data_subject_requests: Row[] = [{ candidate_id: restricted, request_type: 'delete', request_status: 'pending' }];
  const transcript_turns: Row[] = [
    { session_id: id(101), turn_index: 0, speaker: 'bot', text: 'This call is recorded. Is that okay?', turn_started_at_ms: 2_000, is_gate: true },
    { session_id: id(101), turn_index: 1, speaker: 'candidate', text: 'Yes.', turn_started_at_ms: 6_000, is_gate: true },
    { session_id: id(101), turn_index: 2, speaker: 'bot', text: 'When can you join?', turn_started_at_ms: 9_000, is_gate: false },
    { session_id: id(101), turn_index: 3, speaker: 'candidate', text: 'I can join immediately, I have no notice period.', turn_started_at_ms: 13_000, is_gate: false },
  ];
  const roles: Row[] = [{ id: id(90), screening_template: [{ question: 'When can you join?', mandatory: true }] }];
  return { ids: { phone, r1Latest, old5, blocked, restricted, manyDials, rescored }, tables: { candidates, call_sessions, assessments, data_subject_requests, transcript_turns, roles } };
}

describe('the review loader, on the values production stores', () => {
  it('a phone screening (session mode `live`, assessment source `phone`) is reviewable; the refusals keep their order', async () => {
    const w = world();
    const loader = createSupabaseReviewLoader(fakeClient(w.tables).client);
    const pre = await loader.precheck([w.ids.phone, w.ids.r1Latest, w.ids.old5, w.ids.blocked, w.ids.restricted, id(999)]);
    expect(pre.get(w.ids.phone)).toMatchObject({ code: null, latestAssessmentId: id(201) });
    // A later R1 interview does not hide the phone screening: the latest NON-R1 assessment is the one reviewed.
    expect(pre.get(w.ids.r1Latest)).toMatchObject({ code: null, latestAssessmentId: id(203) });
    expect(pre.get(w.ids.old5)?.code).toBe('no_screening');
    expect(pre.get(w.ids.blocked)?.code).toBe('decision_blocked');
    expect(pre.get(w.ids.restricted)?.code).toBe('restricted');
    expect(pre.get(id(999))?.code).toBe('not_found');
  });

  it('a candidate with more unscored dial sessions than one read returns is still found (no read of sessions by candidate)', async () => {
    const w = world();
    const f = fakeClient(w.tables);
    const loader = createSupabaseReviewLoader(f.client);
    expect((await loader.precheck([w.ids.manyDials])).get(w.ids.manyDials)).toMatchObject({ code: null, latestAssessmentId: id(207) });
    expect(f.reads.filter((r) => r.table === 'call_sessions')).toEqual([]);
  });

  it('after a rescore the newest assessment is the one reviewed, and the read asks for `source`', async () => {
    const w = world();
    const f = fakeClient(w.tables);
    const loader = createSupabaseReviewLoader(f.client);
    expect((await loader.precheck([w.ids.rescored])).get(w.ids.rescored)).toMatchObject({ code: null, latestAssessmentId: id(209) });
    expect(f.reads.find((r) => r.table === 'assessments')?.columns.split(',')).toContain('source');
  });

  it('an assessment that is neither a phone screening nor R1 is not_phone', async () => {
    const w = world();
    w.tables.assessments[0]!.source = 'browser';
    const loader = createSupabaseReviewLoader(fakeClient(w.tables).client);
    expect((await loader.precheck([w.ids.phone])).get(w.ids.phone)?.code).toBe('not_phone');
  });

  it('load returns the packet input of a phone screening: numbered-ready turns, the consent turns marked, the questions, the scorer result', async () => {
    const w = world();
    const loader = createSupabaseReviewLoader(fakeClient(w.tables).client);
    const loaded = await loader.load(w.ids.phone);
    if (!loaded.ok) throw new Error(`refused: ${loaded.code}`);
    expect(loaded).toMatchObject({ candidateId: w.ids.phone, sessionId: id(101), assessmentId: id(201), roleId: id(90) });
    expect(loaded.input.session).toMatchObject({ status: 'completed', channel: 'phone' });
    expect(loaded.input.turns.map((t) => [t.speaker, t.isConsent])).toEqual([['bot', true], ['candidate', true], ['bot', false], ['candidate', false]]);
    expect(loaded.input.turns[3]!.startOffsetSec).toBe(12);
    expect(loaded.input.questions).toEqual([{ question: 'When can you join?', mandatory: true }]);
    expect(loaded.input.assessment).toMatchObject({ recommendation: 'advance', scoreScaleMax: 4, evidenceAnswered: 4, evidencePlanned: 5 });
    expect(loaded.input.assessment.metrics[0]).toMatchObject({ key: 'communication', level: 3 });
  });
});
