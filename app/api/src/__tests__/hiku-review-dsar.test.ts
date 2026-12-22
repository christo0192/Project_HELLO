/**
 * Ask Hiku's own reviews and the data-subject request (migration 0229).
 *
 * EXPORT: a candidate's reviews, each with its criteria, are part of their access request; who asked, the chat,
 * the run, the cost, the hashes and the model are not. An export of a candidate with no review is unchanged.
 * DELETE: the reviews go with the candidate through the foreign key (ON DELETE CASCADE on candidate_id, and from
 * a review to its criteria); that is proven on real Postgres in app/supabase/tests/hiku_tables_assert.sql
 * (section 9), and this file pins the text of the migration that makes it so, next to the export.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { getAuditSink, setAuditSink } from '../lib/audit.js';
import { exportDSAR } from '../lib/dsar.js';
import { FIXTURE_NOW_MS, createRecordingFakeDb, fixtureId, type Row, type Tables } from './support/r1-recording-fake-db.js';

const CANDIDATE = fixtureId('c', 1);
const OTHER = fixtureId('c', 2);
const DSAR_ID = 'dsar-00000000-0000-4000-8000-000000000002';
/** A fixture uuid: kind k (a review, d assessment, e chat, f run), number n. */
const uid = (k: 'a' | 'b' | 'd' | 'e' | 'f', n: number): string => `0229000${k === 'a' ? 1 : k === 'b' ? 2 : k === 'd' ? 3 : k === 'e' ? 4 : 5}-0000-4000-8000-${String(n).padStart(12, '0')}`;
const iso = (ms: number): string => new Date(ms).toISOString();

const review = (n: number, candidate: string, extra: Row = {}): Row => ({
  id: uid('a', n),
  candidate_id: candidate,
  session_id: uid('b', n),
  assessment_id: uid('d', n),
  assessment_revision: 2,
  packet_version: 1,
  quotes_dropped: 1,
  injection_seen: true,
  blind: true,
  packet_sha256: 'a'.repeat(64),
  reviewer_prompt_sha256: 'b'.repeat(64),
  model: 'claude-opus-5-6',
  effort: 'medium',
  verdict: 'select',
  scorer_recommendation: 'advance',
  agreement: 'agrees',
  confidence: 'high',
  confidence_basis: { answered_ratio: 1, transcript_cut: false, scorer_status: 'complete', nested: { internal: 'hidden-basis' }, 'Bad Key': 'x' },
  metrics: [{ key: 'communication', level: 3, finding: 'Clear.', evidence: [{ turn: 4, quote: 'night is fine', note: 'hidden-evidence-field' }], rubric: 'hidden-rubric', instruction: 'hidden-instruction', weightBps: 2500 }],
  criteria_seen: ['night_shift_ok'],
  summary: 'Clear and direct answers.',
  requested_by: 'staff-1',
  conversation_id: uid('e', n),
  run_id: uid('f', n),
  cost_usd: 0.12,
  created_at: iso(FIXTURE_NOW_MS - 1000 * n),
  superseded_at: null,
  ...extra,
});

function tables(extra: Tables = {}): Tables {
  return {
    data_subject_requests: [{
      id: DSAR_ID, candidate_id: CANDIDATE, request_type: 'export', request_status: 'pending', requested_by: 'staff-1',
      requested_at: iso(FIXTURE_NOW_MS - 1000), legal_hold_blocked: false, notes: null, metadata: null,
      created_at: iso(FIXTURE_NOW_MS - 1000), updated_at: iso(FIXTURE_NOW_MS - 1000),
    }],
    candidates: [{ id: CANDIDATE, name: 'A', email: 'a@x.test', consent_source: 'job_application', owner_id: null }, { id: OTHER, owner_id: null }],
    call_sessions: [],
    transcript_turns: [],
    assessments: [],
    resumes: [],
    interview_rounds: [],
    interview_round_attempts: [],
    interview_round_recordings: [],
    legal_holds: [],
    erasure_exceptions: [],
    governance_audit: [],
    ...extra,
  };
}

let originalSink: ReturnType<typeof getAuditSink>;
beforeEach(() => {
  originalSink = getAuditSink();
  setAuditSink(() => undefined);
  vi.spyOn(console, 'error').mockImplementation(() => undefined);
});
afterEach(() => {
  setAuditSink(originalSink);
  vi.restoreAllMocks();
});

describe('the DSAR export of Hiku reviews', () => {
  it('lists the candidate\'s reviews with their criteria, newest first, and no one else\'s', async () => {
    const db = createRecordingFakeDb(tables({
      hiku_candidate_reviews: [review(1, CANDIDATE), review(2, OTHER), review(3, CANDIDATE, { verdict: 'reject', superseded_at: iso(FIXTURE_NOW_MS) })],
      hiku_review_criteria: [
        { id: 'k1', review_id: uid('a', 1), criterion_key: 'night_shift_ok', label: 'Okay with night shifts', result: 'meets', finding: 'Said yes.', evidence: [{ turn: 4, quote: 'night is fine' }], confidence: 'high' },
        { id: 'k2', review_id: uid('a', 2), criterion_key: 'night_shift_ok', label: 'someone else', result: 'meets', finding: '', evidence: [], confidence: 'low' },
      ],
    }), { now: () => FIXTURE_NOW_MS });
    const result = await exportDSAR(DSAR_ID, db.client as never);
    expect(result).not.toBeNull();
    const reviews = (result as unknown as { hiku_reviews: Array<Record<string, any>> }).hiku_reviews;
    expect(reviews.map((r) => r.id)).toEqual([uid('a', 1), uid('a', 3)]);
    expect(reviews[0]).toMatchObject({
      verdict: 'select', scorer_recommendation: 'advance', agreement: 'agrees', confidence: 'high', summary: 'Clear and direct answers.',
      criteria: [{ criterion_key: 'night_shift_ok', label: 'Okay with night shifts', result: 'meets', finding: 'Said yes.', evidence: [{ turn: 4, quote: 'night is fine' }], confidence: 'high' }],
    });
    expect(reviews[1]).toMatchObject({ verdict: 'reject', criteria: [] });
    // The record is complete enough to understand: what it was reviewed against and what was found about the person.
    expect(reviews[0]).toMatchObject({ assessment_revision: 2, packet_version: 1, quotes_dropped: 1, injection_seen: true, blind: true, criteria_seen: ['night_shift_ok'] });
    expect(JSON.stringify(reviews)).not.toContain('someone else');
  });

  it('projects metrics, evidence and confidence inputs through explicit field lists: an unknown field never appears', async () => {
    const db = createRecordingFakeDb(tables({
      hiku_candidate_reviews: [review(1, CANDIDATE)],
      hiku_review_criteria: [{ id: 'k1', review_id: uid('a', 1), criterion_key: 'night_shift_ok', label: 'Nights', result: 'meets', finding: '', evidence: [{ turn: 2, quote: 'yes', secret_field: 'hidden-criteria-field' }], confidence: 'high' }],
    }), { now: () => FIXTURE_NOW_MS });
    const result = await exportDSAR(DSAR_ID, db.client as never);
    const [exported] = (result as unknown as { hiku_reviews: Array<Record<string, any>> }).hiku_reviews;
    expect(exported.metrics).toEqual([{ key: 'communication', level: 3, finding: 'Clear.', evidence: [{ turn: 4, quote: 'night is fine' }] }]);
    expect(exported.confidence_basis).toEqual({ answered_ratio: 1, transcript_cut: false, scorer_status: 'complete' });
    expect(exported.criteria[0].evidence).toEqual([{ turn: 2, quote: 'yes' }]);
    const text = JSON.stringify(exported);
    for (const hidden of ['hidden-rubric', 'hidden-instruction', 'weightBps', 'hidden-evidence-field', 'hidden-basis', 'hidden-criteria-field', 'Bad Key']) expect(text, hidden).not.toContain(hidden);
  });

  it('leaves out who asked, the chat, the run, the cost, the hashes and the model', async () => {
    const db = createRecordingFakeDb(tables({ hiku_candidate_reviews: [review(1, CANDIDATE)], hiku_review_criteria: [] }), { now: () => FIXTURE_NOW_MS });
    const result = await exportDSAR(DSAR_ID, db.client as never);
    const text = JSON.stringify((result as unknown as { hiku_reviews: unknown }).hiku_reviews);
    for (const hidden of ['requested_by', 'staff-1', 'conversation_id', 'run_id', 'cost_usd', 'packet_sha256', 'reviewer_prompt_sha256', 'a'.repeat(64), 'claude-opus-5-6', 'effort']) {
      expect(text, hidden).not.toContain(hidden);
    }
  });

  it('omits the field when the candidate has no review (an export without one is unchanged), and when the table is not there yet', async () => {
    const none = createRecordingFakeDb(tables({ hiku_candidate_reviews: [review(2, OTHER)], hiku_review_criteria: [] }), { now: () => FIXTURE_NOW_MS });
    const a = await exportDSAR(DSAR_ID, none.client as never);
    expect(a).not.toBeNull();
    expect('hiku_reviews' in a!).toBe(false);

    // Before 0229 is applied PostgREST answers that the table is not in the schema cache.
    const base = createRecordingFakeDb(tables(), { now: () => FIXTURE_NOW_MS });
    const chain = (code: string): any => {
      const c: any = {};
      for (const m of ['select', 'eq', 'in', 'order']) c[m] = () => c;
      c.then = (resolve: (v: unknown) => unknown) => Promise.resolve({ data: null, error: { code, message: 'not there' } }).then(resolve);
      return c;
    };
    const client = { ...base.client, from: (t: string) => (t === 'hiku_candidate_reviews' ? chain('PGRST205') : base.client.from(t)) };
    const b = await exportDSAR(DSAR_ID, client as never);
    expect(b).not.toBeNull();
    expect('hiku_reviews' in b!).toBe(false);
  });

  it('fails the export on any other read failure, never a quietly incomplete one', async () => {
    const db = createRecordingFakeDb(tables({ hiku_candidate_reviews: [review(1, CANDIDATE)], hiku_review_criteria: [] }), { now: () => FIXTURE_NOW_MS });
    db.failOn('hiku_candidate_reviews', 'select');
    await expect(exportDSAR(DSAR_ID, db.client as never)).rejects.toThrow('dsar_hiku_reviews_read_failed');
    const second = createRecordingFakeDb(tables({ hiku_candidate_reviews: [review(1, CANDIDATE)], hiku_review_criteria: [] }), { now: () => FIXTURE_NOW_MS });
    second.failOn('hiku_review_criteria', 'select');
    await expect(exportDSAR(DSAR_ID, second.client as never)).rejects.toThrow('dsar_hiku_reviews_read_failed');
  });
});

describe('the erasure of a candidate takes their reviews', () => {
  const SQL = readFileSync(path.join(path.dirname(fileURLToPath(import.meta.url)), '../../../supabase/migrations/0229_hiku_candidate_reviews.sql'), 'utf8')
    .replace(/\r\n/g, '\n').replace(/^\s*--.*$/gm, '');

  it('is a foreign key with ON DELETE CASCADE from the review to the candidate and from a criterion to its review', () => {
    expect(SQL).toContain('candidate_id           uuid not null references screening_v2.candidates(id) on delete cascade,');
    expect(SQL).toContain('review_id     uuid not null references screening_v2.hiku_candidate_reviews(id) on delete cascade,');
  });

  it('keys nothing else: session, assessment, scorecard version, role, job, chat and run are plain uuids', () => {
    expect([...SQL.matchAll(/\breferences\b/g)]).toHaveLength(2);
    expect(SQL).not.toMatch(/references screening_v2\.(call_sessions|assessments|hiku_conversations|roles)/);
  });
});
