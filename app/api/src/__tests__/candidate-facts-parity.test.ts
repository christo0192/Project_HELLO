/**
 * M045 S9 parity: the refresher's stored facts equal what the legacy list answers, field by field,
 * over the fixture that covers every state (support/candidate-list-fixture.ts), for every role.
 *
 * The legacy answer is the real route (`GET /api/candidates`) on the in-memory PostgREST double;
 * the stored facts are what `computeCandidateFacts` produces from the same rows; the comparison is
 * the one shadow mode and the complete comparison use (facts.ts). Zero mismatches and zero skips on
 * the consistent fixture; the right field named when a stored row is corrupted.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import request from 'supertest';
import type { SupabaseClient } from '@supabase/supabase-js';
import { createApp } from '../app.js';
import { mockAuthGetUser, type AuthUser } from '../lib/auth.js';
import { scaleDb as engine, type Row } from './support/scale-db.js';
import {
  FIXTURE_OWNER, MAP_ARCHIVED, MAP_DRIFT, MAP_ENABLED, MAP_PAUSED, MAP_WEIRD, fcid, fiso, seedCandidateListFixture,
} from './support/candidate-list-fixture.js';
import { computeCandidateFacts } from '../lib/candidate-facts/compute.js';
import {
  addToTally, compareListRowWithFacts, emptyTally, type CandidateFactsRow, type StoredFactsRow,
} from '../lib/candidate-facts/facts.js';
import { readJobMappingStatuses } from '../lib/candidate-list-enrichment.js';
import { compareAllCandidates } from '../lib/candidate-facts/compare-all.js';
import type { CandidateFactsStore } from '../lib/candidate-facts/store.js';
import { enrichCandidateListRows, LIST_CANDIDATE_COLUMNS } from '../routes/candidates.js';
import { factsVersion } from '../lib/candidate-facts/config.js';

vi.mock('../lib/supabase.js', async () => {
  const { scaleDb } = await import('./support/scale-db.js');
  return { supabase: scaleDb.client, RESUME_BUCKET: 'resumes_v2' };
});

const JWT = 'eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiJ1c2VyLTAwMSIsImFhbCI6ImFhbDIifQ.signature';
const user = (appRole: AuthUser['appRole'], id: string): AuthUser => ({
  id, email: `${appRole}@example.com`, aal: 'aal2', active: true, appRole, orgId: null,
});
const ADMIN = user('admin', '0a000000-0000-4000-8000-0000000000aa');
const VIEWER = user('viewer', '0a000000-0000-4000-8000-0000000000bb');
const INTERVIEWER = user('interviewer', FIXTURE_OWNER);

async function legacyList(u: AuthUser): Promise<Row[]> {
  const app = createApp({
    nodeEnv: 'test', webOrigin: 'http://localhost:5173',
    authDeps: { getUser: mockAuthGetUser(u, JWT) }, auditSinkOverride: async () => {},
  });
  const res = await request(app).get('/api/candidates').set('Authorization', `Bearer ${JWT}`).timeout(5000);
  expect(res.status).toBe(200);
  return res.body as Row[];
}

async function storedFacts(ids: string[]): Promise<Map<string, CandidateFactsRow>> {
  const result = await computeCandidateFacts(ids);
  if (!result.ok) throw new Error(`compute failed: ${result.reason}`);
  expect(result.missing).toEqual([]);
  return new Map(result.rows.map((r) => [r.candidate_id, r]));
}

let ids: string[];

beforeEach(() => {
  engine.reset();
  vi.stubEnv('PHONE_SCREENING_ENABLED', 'true');
  vi.spyOn(console, 'warn').mockImplementation(() => {});
  ids = seedCandidateListFixture(engine);
});

afterEach(() => {
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
});

describe('the stored facts equal the legacy list, field by field', () => {
  for (const [label, u] of [['admin', ADMIN], ['viewer', VIEWER], ['interviewer', INTERVIEWER]] as const) {
    it(`as ${label}: every row, every field, no mismatch and nothing skipped`, async () => {
      const facts = await storedFacts(ids);
      const rows = await legacyList(u);
      const mappingStatus = (await readJobMappingStatuses([MAP_ENABLED, MAP_PAUSED, MAP_DRIFT, MAP_ARCHIVED, MAP_WEIRD]))!;
      const tally = emptyTally();
      for (const row of rows) {
        const result = compareListRowWithFacts(row, facts.get(row.id as string), { mappingStatus, role: u.appRole });
        expect(result.mismatched, `${label} ${String(row.id).slice(-2)}`).toEqual([]);
        addToTally(tally, result, false);
      }
      expect(tally).toMatchObject({
        compared: rows.length, missing: 0, mismatched_rows: 0, skipped: {},
        // The rubric filter's ratings (0183) are stored since 0194 and compared like every other field.
        not_compared: {}, unlisted_fields: {},
      });
      expect(rows.length).toBeGreaterThanOrEqual(26);
    });
  }

  it('stores the derived values the list counts by (spot checks over the fixture)', async () => {
    const f = await storedFacts(ids);
    const at = (i: number) => f.get(fcid(i))!;
    // The display key, and the viewer's key where the reason decides it.
    expect([at(4).status_key, at(4).status_key_viewer]).toEqual(['screening_abandoned', 'phone_failed']);
    expect(at(3).status_key).toBe('abandoned_no_answer');
    expect(at(8).status_key).toBe('phone_cancelled');
    expect(at(10).status_key).toBe('advanced'); // settled beats a failed re-screen cycle
    expect(at(24).status_key).toBe('phone_failed'); // a reason off the allowlist is not echoed
    expect(at(24).phone_state_reason).toBeNull();
    // Dials that reached the phone only.
    expect([at(3).dial_count, at(8).dial_count, at(26).dial_count, at(23).dial_count]).toEqual([3, 0, 2, null]);
    // Arriving shells, and a named one that is not.
    expect([at(13).in_flight_shell, at(14).in_flight_shell, at(26).in_flight_shell]).toEqual([true, true, false]);
    // The date added (version 5, stored as waiting_since): created_at for every candidate, decided or ended too.
    expect(at(0).waiting_since).toBe(fiso(1000));
    expect(at(9).waiting_since).toBe(fiso(1009));
    expect([at(10).status_key, at(3).status_key]).toEqual(['advanced', 'abandoned_no_answer']);
    expect([at(10).waiting_since, at(3).waiting_since]).toEqual([fiso(1010), fiso(1003)]);
    for (const row of f.values()) expect(row.waiting_since, row.candidate_id).toBe(row.created_at);
    // The R1 assessment is not the latest; only an R1 assessment is no assessment.
    expect([at(15).latest_recommendation, at(15).latest_score, at(15).review_state]).toEqual(['hold', 55, 'reviewed']);
    expect([at(16).latest_recommendation, at(16).latest_score, at(16).review_state]).toEqual([null, null, null]);
    // A re-screen: the newer scorecard, not reviewed, and its session.
    expect([at(17).latest_score, at(17).review_state, at(17).latest_session_id]).toEqual([71, 'not_reviewed', '0e000000-0000-4000-8000-000000000171']);
    // Decision-blocked: no recommendation, no score, nothing to review; the block is stored.
    expect([at(11).latest_recommendation, at(11).latest_score, at(11).review_state, at(11).decision_blocked]).toEqual([null, null, null, true]);
    // The newest link's mapping is stored raw: the job STATE is read at query time.
    expect([at(9).ashby_job_mapping_id, at(19).ashby_job_mapping_id, at(18).ashby_job_mapping_id]).toEqual([MAP_PAUSED, MAP_ARCHIVED, null]);
    expect([at(1).intake_type, at(2).intake_type, at(18).intake_type]).toEqual(['resume_parsing', 'phone_parsing', null]);
    expect([at(19).resume_review, at(20).resume_review, at(2).resume_review]).toEqual(['needs_review', 'cancelled', null]);
    expect(at(22).owner_id).not.toBe(FIXTURE_OWNER);
  });

  it('holds no personal data: no name, email or number in any stored row', async () => {
    const f = await storedFacts(ids);
    const text = JSON.stringify([...f.values()]);
    expect(text).not.toMatch(/Made Up|example\.test|\+91\d{10}/);
    for (const row of f.values()) {
      expect(Object.keys(row)).not.toEqual(expect.arrayContaining(['name']));
      expect(Object.keys(row).some((k) => /name|email|phone_e164|phone_raw/.test(k))).toBe(false);
    }
  });

  it('with the phone flag off, the facts say never dialled, as the list does, and the version differs', async () => {
    vi.stubEnv('PHONE_SCREENING_ENABLED', 'false');
    const f = await storedFacts(ids);
    const rows = await legacyList(ADMIN);
    const mappingStatus = (await readJobMappingStatuses([MAP_ENABLED, MAP_PAUSED, MAP_DRIFT]))!;
    for (const row of rows) {
      expect(compareListRowWithFacts(row, f.get(row.id as string), { mappingStatus, role: 'admin' }).mismatched).toEqual([]);
    }
    expect(f.get(fcid(3))).toMatchObject({ dial_count: 0, phone_state: null, status_key: 'queued' });
    expect(factsVersion(false)).not.toBe(factsVersion(true));
  });
});

describe('the comparison finds what is wrong, by field name only', () => {
  it('names the corrupted field, counts a missing row, and keeps a pending refresh apart', async () => {
    const f = await storedFacts(ids);
    const rows = await legacyList(ADMIN);
    const mappingStatus = (await readJobMappingStatuses([MAP_ENABLED, MAP_PAUSED, MAP_DRIFT]))!;
    f.set(fcid(3), { ...f.get(fcid(3))!, dial_count: 4 });
    f.set(fcid(9), { ...f.get(fcid(9))!, status_key: 'queued', review_state: 'not_reviewed' });
    f.set(fcid(2), { ...f.get(fcid(2))!, ashby_job_mapping_id: MAP_PAUSED });
    f.set(fcid(5), { ...f.get(fcid(5))!, latest_score: 12 });
    f.delete(fcid(0));
    const tally = emptyTally();
    for (const row of rows) {
      const id = row.id as string;
      addToTally(tally, compareListRowWithFacts(row, f.get(id), { mappingStatus, role: 'admin' }), id === fcid(5));
    }
    expect(tally).toEqual({
      compared: 27,
      missing: 1,
      mismatched_rows: 3,
      mismatched_rows_pending_refresh: 1,
      fields: { dial_count: 1, status_key: 1, review_state: 1, ashby_job_status: 1, ashby_job_id: 1 },
      skipped: {},
      not_compared: {},
      unlisted_fields: {},
    });
  });

  it('rubric is stored and compared (0194): a different one is a mismatch, a missing one is skipped', async () => {
    const f = await storedFacts(ids);
    const rows = await legacyList(ADMIN);
    const mappingStatus = (await readJobMappingStatuses([MAP_ENABLED, MAP_PAUSED, MAP_DRIFT]))!;
    const rated = rows.find((r) => r.id === fcid(9))!;
    expect(rated.rubric).toMatchObject({ ratings: { communication: [3, 'a1b2c3d4e5f6'] } });
    expect(f.get(fcid(9))!.rubric).toEqual(rated.rubric);
    // The decision-blocked candidate's ratings are never stored, as the list never shows them.
    expect(f.get(fcid(11))!.rubric).toBeNull();
    // Key order does not matter; a different value does.
    const reordered = { ...rated, rubric: { ratings: (rated.rubric as { ratings: unknown }).ratings, role_id: (rated.rubric as { role_id: string }).role_id } };
    expect(compareListRowWithFacts(reordered, f.get(fcid(9)), { mappingStatus, role: 'admin' }).mismatched).toEqual([]);
    const changed = { ...rated, rubric: { role_id: 'x', ratings: {} }, brand_new_field: 1 };
    const result = compareListRowWithFacts(changed, f.get(fcid(9)), { mappingStatus, role: 'admin' });
    expect(result).toMatchObject({ mismatched: ['rubric'], notCompared: [], unlisted: ['brand_new_field'] });
    // A legacy row whose ratings read failed carries no rubric: it vouches for nothing.
    const { rubric: _r, ...degraded } = rated;
    expect(compareListRowWithFacts(degraded, f.get(fcid(9)), { mappingStatus, role: 'admin' })).toMatchObject({ mismatched: [], skipped: ['rubric'] });
    const tally = emptyTally();
    addToTally(tally, result, false);
    expect(tally).toMatchObject({ mismatched_rows: 1, fields: { rubric: 1 }, not_compared: {}, unlisted_fields: { brand_new_field: 1 } });
  });

  it('ta_decision is stored and compared (0198): the shown recommendation\'s session only, null when blocked or untracked', async () => {
    const f = await storedFacts(ids);
    const at = (i: number) => f.get(fcid(i))!.ta_decision;
    // FIXTURE_TA: 9 accepted, 10 pending, 4 rejected, 15 pending (its phone session, not the R1 one), 17 untracked
    // (its newer session has none, its older one's is never read), 11 blocked (never read).
    expect([at(9), at(10), at(4), at(15), at(17), at(11)]).toEqual(['accepted', 'pending', 'rejected', 'pending', null, null]);
    // No recommendation, no decision (the facts' check refuses one).
    for (const row of f.values()) if (row.latest_recommendation === null) expect(row.ta_decision, row.candidate_id).toBeNull();
    const rows = await legacyList(ADMIN);
    const mappingStatus = (await readJobMappingStatuses([MAP_ENABLED, MAP_PAUSED, MAP_DRIFT]))!;
    const row9 = rows.find((r) => r.id === fcid(9))!;
    expect(row9.ta_decision).toBe('accepted');
    expect(compareListRowWithFacts({ ...row9, ta_decision: 'rejected' }, f.get(fcid(9)), { mappingStatus, role: 'admin' }).mismatched).toEqual(['ta_decision']);
    // A legacy row that carries no TA decision (switched off, or its read failed) vouches for nothing.
    const { ta_decision: _t, ...degraded } = row9;
    expect(compareListRowWithFacts(degraded, f.get(fcid(9)), { mappingStatus, role: 'admin' })).toMatchObject({ mismatched: [], skipped: ['ta_decision'] });
  });

  it('switched off: nothing is read, and every stored TA decision is null', async () => {
    vi.stubEnv('CANDIDATE_TA_DECISION', 'off');
    const real = engine.rpc!;
    const asked: string[] = [];
    engine.rpc = (name, args) => { asked.push(name); return real(name, args); };
    try {
      const f = await storedFacts(ids);
      expect([...f.values()].every((row) => row.ta_decision === null)).toBe(true);
      expect(asked).not.toContain('candidate_ta_decisions');
      expect('ta_decision' in (await legacyList(ADMIN))[0]!).toBe(false);
    } finally {
      engine.rpc = real;
    }
  });

  it('skips what a degraded legacy read cannot vouch for, instead of calling it a mismatch', async () => {
    const f = await storedFacts(ids);
    engine.failWhen = (q) => q.table === 'phone_engagements' || q.table === 'phone_review_marks';
    const rows = await legacyList(ADMIN);
    const mappingStatus = (await readJobMappingStatuses([MAP_ENABLED, MAP_PAUSED, MAP_DRIFT]))!;
    const tally = emptyTally();
    for (const row of rows) addToTally(tally, compareListRowWithFacts(row, f.get(row.id as string), { mappingStatus, role: 'admin' }), false);
    expect(tally.mismatched_rows).toBe(0);
    expect(tally.skipped.dial_count).toBeGreaterThan(0);
    expect(tally.skipped.review_state).toBe(27);
  });
});

describe('the refresher fails a batch rather than storing a degraded fact', () => {
  for (const table of ['candidates', 'assessments', 'call_sessions', 'ashby_application_links', 'phone_engagements', 'phone_review_marks']) {
    it(`a failed ${table} read fails the batch`, async () => {
      engine.failWhen = (q) => q.table === table;
      const result = await computeCandidateFacts(ids);
      expect(result.ok).toBe(false);
    });
  }

  it('a failed rubric read (0194) fails the batch with its reason, never stores a missing rating', async () => {
    const real = engine.rpc!;
    engine.rpc = (name, args) => (name === 'assessment_rubrics'
      ? { data: null, error: { message: 'failed', details: '', hint: '', code: 'XX000' } }
      : real(name, args));
    try {
      expect(await computeCandidateFacts(ids)).toEqual({ ok: false, reason: 'rubric_read' });
    } finally {
      engine.rpc = real;
    }
  });

  it('a failed TA decision read (0198) fails the batch with its reason, never stores a wrong null', async () => {
    const real = engine.rpc!;
    engine.rpc = (name, args) => (name === 'candidate_ta_decisions'
      ? { data: null, error: { message: 'failed', details: '', hint: '', code: 'XX000' } }
      : real(name, args));
    try {
      expect(await computeCandidateFacts(ids)).toEqual({ ok: false, reason: 'ta_decision_read' });
      // The legacy list leaves the field off every row instead (never a confident null).
      const rows = await legacyList(ADMIN);
      expect(rows.some((r) => 'ta_decision' in r)).toBe(false);
    } finally {
      engine.rpc = real;
    }
  });

  it('a rubric read failing for ONE candidate: retried one by one, that one fails alone, the rest are computed', async () => {
    const real = engine.rpc!;
    const bad = '1b000000-0000-4000-8000-000000000090'; // candidate 9's latest assessment
    engine.rpc = (name, args) => {
      const asked = ((args as { p_assessment_ids?: string[] })?.p_assessment_ids ?? []);
      return name === 'assessment_rubrics' && asked.includes(bad)
        ? { data: null, error: { message: 'failed', details: '', hint: '', code: 'XX000' } }
        : real(name, args);
    };
    try {
      const result = await computeCandidateFacts(ids);
      expect(result.ok).toBe(true);
      if (!result.ok) return;
      expect(result.failed).toEqual([{ id: fcid(9), reason: 'rubric_read' }]);
      expect(result.rows.map((r) => r.candidate_id)).not.toContain(fcid(9));
      expect(result.rows).toHaveLength(26);
      // The others still carry their ratings: candidate 17's latest is unrated (null), as on the list.
      expect(result.rows.find((r) => r.candidate_id === fcid(17))!.rubric).toBeNull();
    } finally {
      engine.rpc = real;
    }
  });

  it('answers candidates that no longer exist as missing', async () => {
    const gone = '0d000000-0000-4000-8000-000000009999';
    const result = await computeCandidateFacts([fcid(0), gone]);
    expect(result).toMatchObject({ ok: true, missing: [gone] });
  });

  it('reads no phone number, email or other unlisted column of the candidate', async () => {
    await computeCandidateFacts(ids);
    const selects = engine.queries.filter((q) => q.table === 'candidates').map((q) => q.select ?? '');
    expect(selects.length).toBeGreaterThan(0);
    for (const s of selects) expect(s).not.toMatch(/email|phone|skills|parsed/);
  });
});

describe('the complete comparison (compare-all) over every candidate', () => {
  /** A store whose facts are the computed ones, with optional damage. */
  function storeOver(facts: Map<string, CandidateFactsRow>, dirty = new Set<string>(), extra = 0): CandidateFactsStore {
    const stored = (r: CandidateFactsRow): StoredFactsRow => ({
      ...r, source_stamp: '0'.repeat(32), facts_version: factsVersion(), source_claimed_at: fiso(0), refreshed_at: fiso(0),
    });
    return {
      readFacts: async (wanted: readonly string[]) => new Map(
        wanted.filter((id: string) => facts.has(id)).map((id: string): [string, StoredFactsRow] => [id, stored(facts.get(id)!)]),
      ),
      readDirty: async (wanted: readonly string[]) => new Set(wanted.filter((id: string) => dirty.has(id))),
      health: async () => ({ facts_without_candidate: extra }),
    } as unknown as CandidateFactsStore;
  }
  const deps = (store: CandidateFactsStore) => ({
    client: engine.client as unknown as SupabaseClient, store, enrich: enrichCandidateListRows,
    candidateColumns: LIST_CANDIDATE_COLUMNS, sleep: async () => {},
  });

  it('a stored row of an older facts version with no ratings is pending, not a rubric mismatch (0194)', async () => {
    const facts = await storedFacts(ids);
    // Candidate 9 is rated; its stored row is of the version before the rubric was stored.
    facts.set(fcid(9), { ...facts.get(fcid(9))!, rubric: null });
    const store = storeOver(facts);
    const older = { ...store, readFacts: async (w: readonly string[]) => {
      const m = await store.readFacts(w);
      const f = m.get(fcid(9));
      if (f) m.set(fcid(9), { ...f, facts_version: factsVersion() - 2 });
      return m;
    } } as CandidateFactsStore;
    const result = await compareAllCandidates(deps(older), { offset: 0, batchSize: 500, budgetMs: 60_000, pauseMs: 0 });
    expect(result.tally).toMatchObject({ mismatched_rows: 0, mismatched_rows_pending_refresh: 1, fields: {} });
    // Of the current version, the same row is a mismatch.
    const current = await compareAllCandidates(deps(store), { offset: 0, batchSize: 500, budgetMs: 60_000, pauseMs: 0 });
    expect(current.tally).toMatchObject({ mismatched_rows: 1, fields: { rubric: 1 } });
  });

  it('answers zero on a consistent read model, across batches', async () => {
    const facts = await storedFacts(ids);
    const result = await compareAllCandidates(deps(storeOver(facts)), { offset: 0, batchSize: 10, budgetMs: 60_000, pauseMs: 0 });
    expect(result).toEqual({
      tally: {
        compared: 27, missing: 0, mismatched_rows: 0, mismatched_rows_pending_refresh: 0, fields: {}, skipped: {},
        not_compared: {}, unlisted_fields: {},
      },
      extra: 0, failed_batches: 0, next_offset: null,
    });
  });

  it('answers the right counts on a corrupted one, and its answer holds no id or value', async () => {
    const facts = await storedFacts(ids);
    facts.delete(fcid(1));
    facts.set(fcid(13), { ...facts.get(fcid(13))!, in_flight_shell: false });
    facts.set(fcid(15), { ...facts.get(fcid(15))!, latest_recommendation: 'advance' });
    const result = await compareAllCandidates(deps(storeOver(facts, new Set([fcid(15)]), 2)), { offset: 0, batchSize: 500, budgetMs: 60_000, pauseMs: 0 });
    expect(result).toEqual({
      tally: {
        compared: 27, missing: 1, mismatched_rows: 1, mismatched_rows_pending_refresh: 1, fields: { in_flight_shell: 1 }, skipped: {},
        not_compared: {}, unlisted_fields: {},
      },
      extra: 2, failed_batches: 0, next_offset: null,
    });
    expect(JSON.stringify(result)).not.toMatch(/[0-9a-f]{8}-[0-9a-f]{4}-|Made Up|example/);
  });

  it('stops at its time budget and resumes by offset without counting a row twice', async () => {
    const facts = await storedFacts(ids);
    let clock = 0;
    const store = storeOver(facts);
    const first = await compareAllCandidates({ ...deps(store), now: () => (clock += 1000) }, { offset: 0, batchSize: 10, budgetMs: 1500, pauseMs: 0 });
    // The clock reads 1 s per call: start, after batch 1 (1 s used, under budget), after batch 2 (2 s: stop).
    expect(first.next_offset).toBe(20);
    expect(first.tally.compared).toBe(20);
    const rest = await compareAllCandidates(deps(store), { offset: first.next_offset!, batchSize: 10, budgetMs: 60_000, pauseMs: 0 });
    expect(rest.tally.compared).toBe(7);
    expect(rest.next_offset).toBeNull();
  });

  it('writes nothing', async () => {
    const facts = await storedFacts(ids);
    engine.queries.length = 0;
    await compareAllCandidates(deps(storeOver(facts)), { offset: 0, batchSize: 500, budgetMs: 60_000, pauseMs: 0 });
    expect(engine.queries.filter((q) => q.op !== 'select')).toEqual([]);
  });
});
