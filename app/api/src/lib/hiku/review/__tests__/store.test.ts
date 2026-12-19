import { describe, expect, it, vi } from 'vitest';
import type { SupabaseClient } from '@supabase/supabase-js';
import { sha256Hex } from '../../canonical.js';
import { HikuStoreError } from '../../store.js';
import { computeConfidence } from '../confidence.js';
import { criteriaOf, decideReuse, isReviewStale, loadCurrentReview, reviewArguments, REVIEW_MAX_AGE_DAYS, storeReview, type NewReview, type NewReviewCriterion, type ReuseInput, type StoredReview } from '../store.js';
import { unionCriteria } from '../criteria.js';

const uuid = (n: number): string => `00000000-0000-4000-8000-${String(n).padStart(12, '0')}`;
const PROMPT_HASH = sha256Hex('reviewer prompt v1');
const PACKET_HASH = sha256Hex('packet');

const review = (over: Partial<NewReview> = {}): NewReview => ({
  candidateId: uuid(1), sessionId: uuid(2), assessmentId: uuid(3), assessmentRevision: 1, scorecardVersionId: uuid(4), roleId: uuid(5), jobMappingId: null,
  packetSha256: PACKET_HASH, packetVersion: 1, reviewerPromptSha256: PROMPT_HASH, model: 'claude-opus-5-5', effort: 'medium',
  verdict: 'borderline', scorerRecommendation: 'hold', agreement: 'agrees', confidence: 'medium',
  confidenceBasis: computeConfidence({ sessionCompleted: true, evidenceAnswered: 4, evidencePlanned: 5, substantiveCandidateTurns: 5, transcriptCut: false, scorerPartial: false, scorerStatus: 'complete', decisive: [], quotesKept: 3, quotesDropped: 0 }).basis,
  metrics: [{ key: 'communication', name: 'Communication', weight_bps: 10000, level: 3, scorer_level: 3, finding: 'Clear.', evidence: [{ turn: 4, quote: 'fifteen days' }], quotes_dropped: 0 }],
  criteriaSeen: ['night_shift_ok'], summary: 'A clear candidate.', quotesDropped: 0, injectionSeen: false, blind: true,
  requestedBy: uuid(6), conversationId: uuid(7), runId: uuid(8), costUsd: 0.12,
  ...over,
});
const criteria: NewReviewCriterion[] = [{ key: 'night_shift_ok', label: 'Okay with night shifts', result: 'meets', finding: 'Fine.', evidence: [{ turn: 8, quote: 'Night shifts are fine' }], confidence: 'medium' }];

function fakeClient(response: { data?: unknown; error?: { code?: string; message?: string } | null } | Error) {
  const calls: Array<{ name: string; args: Record<string, unknown> }> = [];
  const client = {
    rpc: async (name: string, args: Record<string, unknown>) => {
      calls.push({ name, args });
      if (response instanceof Error) throw response;
      return { data: response.data ?? null, error: response.error ?? null };
    },
  } as unknown as SupabaseClient;
  return { client, calls };
}

describe('storeReview', () => {
  it('stores through the database function in ONE call, with the review and its criteria as snake_case JSON', async () => {
    const { client, calls } = fakeClient({ data: uuid(99) });
    const log = vi.fn();
    const r = await storeReview(client, review(), criteria, log);
    expect(r).toEqual({ ok: true, id: uuid(99), trimmed: false });
    expect(calls).toHaveLength(1);
    expect(calls[0]!.name).toBe('hiku_review_store');
    expect(Object.keys(calls[0]!.args).sort()).toEqual(['p_criteria', 'p_review']);
    const p = calls[0]!.args.p_review as Record<string, unknown>;
    expect(p).toMatchObject({ candidate_id: uuid(1), verdict: 'borderline', scorer_recommendation: 'hold', agreement: 'agrees', confidence: 'medium', criteria_seen: ['night_shift_ok'], blind: true, packet_version: 1, assessment_revision: 1 });
    expect(calls[0]!.args.p_criteria).toEqual([{ criterion_key: 'night_shift_ok', label: 'Okay with night shifts', result: 'meets', finding: 'Fine.', evidence: [{ turn: 8, quote: 'Night shifts are fine' }], confidence: 'medium' }]);
    expect(log).not.toHaveBeenCalled();
  });

  it('55000 (erasure or restriction open) becomes a typed refusal; nothing else happens', async () => {
    const { client, calls } = fakeClient({ error: { code: '55000', message: 'hiku_review_store_erasure_pending' } });
    const log = vi.fn();
    expect(await storeReview(client, review(), criteria, log)).toEqual({ ok: false, code: 'erasure_or_restriction_open', sqlstate: '55000' });
    expect(calls).toHaveLength(1);
  });

  it('P0002 (candidate gone) becomes a typed refusal', async () => {
    const { client } = fakeClient({ error: { code: 'P0002' } });
    expect(await storeReview(client, review(), criteria, vi.fn())).toEqual({ ok: false, code: 'candidate_gone', sqlstate: 'P0002' });
  });

  it('22023 (bad arguments, a bug) is logged by code only, never with the payload', async () => {
    const { client } = fakeClient({ error: { code: '22023', message: 'a message that holds Clear and fifteen days' } });
    const log = vi.fn();
    const r = await storeReview(client, review({ summary: 'A secret summary about the candidate' }), criteria, log);
    expect(r).toEqual({ ok: false, code: 'bad_arguments', sqlstate: '22023' });
    expect(log).toHaveBeenCalledTimes(1);
    expect(log).toHaveBeenCalledWith('review_store_refused', { code: 'bad_arguments', sqlstate: '22023' });
    const logged = JSON.stringify(log.mock.calls);
    for (const leak of ['secret summary', uuid(1), 'fifteen days', 'Clear']) expect(logged).not.toContain(leak);
    expect(JSON.stringify(r)).not.toContain('secret summary');
  });

  it('any other database error, or a thrown one, is store_failed, never an exception', async () => {
    expect(await storeReview(fakeClient({ error: { code: '57014' } }).client, review(), criteria, vi.fn())).toEqual({ ok: false, code: 'store_failed', sqlstate: '57014' });
    expect(await storeReview(fakeClient({ error: { code: 'PGRST202' } }).client, review(), criteria, vi.fn())).toEqual({ ok: false, code: 'store_failed' });
    expect(await storeReview(fakeClient(new Error('network down with candidate details')).client, review(), criteria, vi.fn())).toEqual({ ok: false, code: 'store_failed' });
    expect(await storeReview(fakeClient({ data: 'not-a-uuid' }).client, review(), criteria, vi.fn())).toEqual({ ok: false, code: 'store_failed' });
  });

  it('a review that fails our own checks never reaches the database', async () => {
    const bad: Array<[Partial<NewReview>, NewReviewCriterion[]]> = [
      [{ summary: 's'.repeat(601) }, criteria],
      [{ candidateId: 'not-a-uuid' }, criteria],
      [{ packetSha256: 'short' }, criteria],
      [{ verdict: 'maybe' as never }, criteria],
      [{ criteriaSeen: ['night_shift_ok', 'domain_relevance'] }, criteria],
      [{}, [{ ...criteria[0]!, label: 'l'.repeat(121) }]],
      [{}, [{ ...criteria[0]!, key: 'free text' }]],
      [{ criteriaSeen: ['night_shift_ok', 'night_shift_ok'] }, [criteria[0]!, criteria[0]!]],
    ];
    for (const [over, crit] of bad) {
      const { client, calls } = fakeClient({ data: uuid(99) });
      expect(await storeReview(client, review(over), crit, vi.fn())).toEqual({ ok: false, code: 'bad_arguments' });
      expect(calls).toHaveLength(0);
    }
  });

  it('a review at the size limit is accepted, and a worse one is trimmed to fit before it is sent', async () => {
    const wide = (n: number): NewReview['metrics'] => Array.from({ length: n }, (_, i) => ({ key: `metric_${String(i).padStart(2, '0')}`, name: '日'.repeat(100), weight_bps: 500, level: 3, scorer_level: 3, finding: '日'.repeat(400), evidence: Array.from({ length: 4 }, (_, q) => ({ turn: q + 1, quote: '日'.repeat(120) })), quotes_dropped: 0 }));
    const { client, calls } = fakeClient({ data: uuid(99) });
    const r = await storeReview(client, review({ metrics: wide(20) }), criteria, vi.fn());
    expect(r).toEqual({ ok: true, id: uuid(99), trimmed: true });
    const sent = (calls[0]!.args.p_review as { metrics: unknown }).metrics;
    // Postgres prints a space after each colon and comma; count it.
    const text = JSON.stringify(sent).replace(/("(?:[^"\\]|\\.)*")|([:,])/g, (m, s, p) => (s ? s : `${p} `));
    expect(Buffer.byteLength(text, 'utf8')).toBeLessThanOrEqual(32_768);
  });

  it('reviewArguments is the single place the call\'s arguments are built', () => {
    const a = reviewArguments(review(), criteria);
    expect(a).not.toBeNull();
    expect(a!.p_review).not.toHaveProperty('candidateId');
    expect(reviewArguments(review({ criteriaSeen: [] }), criteria)).toBeNull();
  });
});

// ── reading and reuse ──────────────────────────────────────────────────

function fakeReader(rows: { review: Record<string, unknown> | null; criteria: Array<Record<string, unknown>> }, fail?: 'review' | 'criteria') {
  const calls: string[] = [];
  const chain = (table: string): unknown => {
    const q: Record<string, unknown> = {};
    const self = (): unknown => q;
    q.select = (cols: string) => { calls.push(`${table}.select(${cols.split(',').length} columns)`); return q; };
    q.eq = (col: string, val: string) => { calls.push(`${table}.eq(${col}, ${val})`); return q; };
    q.is = (col: string, val: null) => { calls.push(`${table}.is(${col}, ${val})`); return q; };
    q.maybeSingle = async () => (fail === 'review' ? { data: null, error: { code: 'XX000' } } : { data: rows.review, error: null });
    q.then = (resolve: (v: unknown) => unknown) => resolve(fail === 'criteria' ? { data: null, error: { code: 'XX000' } } : { data: rows.criteria, error: null });
    void self;
    return q;
  };
  return { client: { from: (t: string) => chain(t) } as unknown as SupabaseClient, calls };
}

const row = (over: Record<string, unknown> = {}): Record<string, unknown> => ({
  id: uuid(50), candidate_id: uuid(1), session_id: uuid(2), assessment_id: uuid(3), assessment_revision: 1, packet_sha256: PACKET_HASH, packet_version: 1,
  reviewer_prompt_sha256: PROMPT_HASH, verdict: 'borderline', scorer_recommendation: 'hold', agreement: 'agrees', confidence: 'medium',
  confidence_basis: { result: 'medium' }, metrics: [], summary: 'ok', quotes_dropped: 0, injection_seen: false, created_at: '2026-12-10T10:00:00.000Z', ...over,
});

describe('loadCurrentReview', () => {
  it('reads the current review (not superseded) and its criteria, and nothing else', async () => {
    const { client, calls } = fakeReader({ review: row(), criteria: [{ criterion_key: 'night_shift_ok', label: 'Okay with night shifts', result: 'meets', finding: 'Fine.', evidence: [], confidence: 'medium' }] });
    const r = await loadCurrentReview(client, uuid(1));
    expect(r).toMatchObject({ id: uuid(50), assessmentId: uuid(3), verdict: 'borderline', criteria: [{ key: 'night_shift_ok', label: 'Okay with night shifts' }] });
    expect(calls.filter((c) => c.includes('.eq(') || c.includes('.is('))).toEqual([`hiku_candidate_reviews.eq(candidate_id, ${uuid(1)})`, 'hiku_candidate_reviews.is(superseded_at, null)', `hiku_review_criteria.eq(review_id, ${uuid(50)})`]);
    expect(criteriaOf(r!)).toEqual([{ key: 'night_shift_ok', label: 'Okay with night shifts' }]);
  });
  it('returns null when there is none, and throws (never "no review") when a read fails', async () => {
    expect(await loadCurrentReview(fakeReader({ review: null, criteria: [] }).client, uuid(1))).toBeNull();
    await expect(loadCurrentReview(fakeReader({ review: row(), criteria: [] }, 'review').client, uuid(1))).rejects.toBeInstanceOf(HikuStoreError);
    await expect(loadCurrentReview(fakeReader({ review: row(), criteria: [] }, 'criteria').client, uuid(1))).rejects.toThrow('hiku_review_read');
    await expect(loadCurrentReview(fakeReader({ review: row({ verdict: undefined }), criteria: [] }).client, uuid(1))).rejects.toThrow('hiku_review_bad_row');
    await expect(loadCurrentReview(fakeReader({ review: null, criteria: [] }).client, 'nope')).rejects.toThrow('hiku_review_read');
  });
});

describe('reuse', () => {
  const stored = (): StoredReview => ({
    id: uuid(50), candidateId: uuid(1), sessionId: uuid(2), assessmentId: uuid(3), assessmentRevision: 1, packetSha256: PACKET_HASH, packetVersion: 1, reviewerPromptSha256: PROMPT_HASH,
    verdict: 'borderline', scorerRecommendation: 'hold', agreement: 'agrees', confidence: 'medium', confidenceBasis: {}, metrics: [], summary: '', quotesDropped: 0, injectionSeen: false, createdAt: '2026-12-10T10:00:00.000Z',
    criteria: [{ key: 'night_shift_ok', label: 'Night', result: 'meets', finding: '', evidence: [], confidence: 'medium' }, { key: 'notice_ready_to_join', label: 'Notice', result: 'unclear', finding: '', evidence: [], confidence: 'low' }],
  });
  const input = (over: Partial<ReuseInput> = {}): ReuseInput => ({ current: stored(), viewStale: false, currentReviewerPromptSha256: PROMPT_HASH, currentPacketVersion: 1, askedCriterionKeys: ['night_shift_ok'], ...over });

  it('reuses a fresh review that covers every asked key', () => {
    expect(decideReuse(input())).toMatchObject({ action: 'reuse', review: { id: uuid(50) } });
    expect(decideReuse(input({ askedCriterionKeys: [] })).action).toBe('reuse');
    expect(decideReuse(input({ askedCriterionKeys: ['night_shift_ok', 'notice_ready_to_join'] })).action).toBe('reuse');
  });
  it('reviews again when there is none', () => {
    expect(decideReuse(input({ current: null, askedCriterionKeys: ['night_shift_ok'] }))).toEqual({ action: 'review', reasons: ['no_current_review'], missingCriterionKeys: ['night_shift_ok'] });
  });
  it('the database half: stale (a newer assessment or too old) is a new review, and so is a stale value nobody could read', () => {
    expect(decideReuse(input({ viewStale: true }))).toMatchObject({ action: 'review', reasons: ['stale'] });
    expect(decideReuse(input({ viewStale: null }))).toMatchObject({ action: 'review', reasons: ['stale_unknown'] });
  });
  it('the API half: a changed reviewer prompt or packet version is a new review even when the database says fresh', () => {
    expect(decideReuse(input({ currentReviewerPromptSha256: sha256Hex('reviewer prompt v2') }))).toMatchObject({ action: 'review', reasons: ['reviewer_prompt_changed'] });
    expect(decideReuse(input({ currentPacketVersion: 2 }))).toMatchObject({ action: 'review', reasons: ['packet_version_changed'] });
  });
  it('an asked criterion the review does not cover is a new review, and names it', () => {
    expect(decideReuse(input({ askedCriterionKeys: ['night_shift_ok', 'domain_relevance'] }))).toEqual({ action: 'review', reasons: ['criteria_missing'], missingCriterionKeys: ['domain_relevance'] });
  });
  it('several reasons are all reported', () => {
    expect(decideReuse(input({ viewStale: true, currentPacketVersion: 3, askedCriterionKeys: ['domain_relevance'] }))).toMatchObject({ reasons: ['stale', 'packet_version_changed', 'criteria_missing'] });
  });
  it('the new review carries the union of the stored and the newly asked criteria', () => {
    const d = decideReuse(input({ askedCriterionKeys: ['domain_relevance'] }));
    expect(d.action).toBe('review');
    const u = unionCriteria(criteriaOf(stored()), [{ key: 'domain_relevance', label: 'Edtech' }]);
    expect(u.ok && u.criteria.map((c) => c.key)).toEqual(['night_shift_ok', 'notice_ready_to_join', 'domain_relevance']);
  });
});

describe('isReviewStale (the view\'s own rule, for callers that read the tables)', () => {
  const r = { assessmentId: uuid(3), createdAt: '2026-12-10T10:00:00.000Z' };
  const now = Date.parse('2026-12-19T10:00:00.000Z');
  it('a newer assessment makes it stale; so does age over 90 days; nothing else does', () => {
    expect(isReviewStale(r, uuid(3), now)).toBe(false);
    expect(isReviewStale(r, uuid(9), now)).toBe(true);
    expect(isReviewStale(r, null, now)).toBe(true);
    expect(isReviewStale(r, uuid(3), Date.parse(r.createdAt) + REVIEW_MAX_AGE_DAYS * 86_400_000)).toBe(false);
    expect(isReviewStale(r, uuid(3), Date.parse(r.createdAt) + REVIEW_MAX_AGE_DAYS * 86_400_000 + 1)).toBe(true);
    expect(isReviewStale({ ...r, createdAt: 'garbage' }, uuid(3), now)).toBe(true);
  });
});
