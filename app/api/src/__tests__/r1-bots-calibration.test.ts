/**
 * Structured Lexy bots, slice S4: Calibrate and Suggest (design v3 sections 6.3, 3.2, m10, V2-M8;
 * acceptance 9.1 S4 "Calibration: an interviewer sees only rounds of candidates they own; admin
 * sees all; the preview equals applyScorecard over the same scoped rows and calls no model" and
 * "suggest uses candidateAccess").
 *
 * Stored data follows design 6.6: a pinned round (r1_bot_id, r1_bot_version_id) points at its
 * assessment (interview_rounds.assessment_id, as the R1 queue reads it); the assessment's
 * metric_results carry one entry per topic (metricKey = topic id, level, criteria, status), and
 * the session's final ledger is in r1_structured_runs.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import request from 'supertest';

vi.mock('../lib/supabase.js', async () => {
  const { botsDb } = await import('./support/r1-bots-fake-db.js');
  return { supabase: botsDb.client, RESUME_BUCKET: 'resumes_v2' };
});

import { createApp } from '../app.js';
import { mockAuthGetUser, type AuthUser } from '../lib/auth.js';
import { MemoryRateLimitStore, setRateLimitStore } from '../lib/rate-limit.js';
import { applyScorecard, type ScorecardV1Value } from '../lib/r1/structured/scorecard.js';
import { factsVersion } from '../lib/candidate-facts/config.js';
import { botsDb, type Row } from './support/r1-bots-fake-db.js';
import {
  ADMIN, AUTH, BOT_A, BOT_B, INT1, INT2, JOB_1, JWT, TOPIC_CORE_1, VIEWER, seedAttachment, seedBot, seedMapping, stubModel,
  validLedger, validScorecard, validScript, versionIdOf,
} from './support/r1-bots-fixtures.js';

// ═════════════════════════════════════════════════════════════════════════════════════════════
//  ASSUMED NAMES AND SHAPES (the design does not fix these; align with the builder here, once)
//
//  C1. GET /:id/calibration?limit= answers {rows:[{round_id, ...}]} (`rows`, `rounds` or `items`;
//      the round id as `round_id` or `id`). A limit over 200 is capped or refused, never served.
//  C2. POST /:id/calibration/preview {scorecard} answers {before:{advance, hold, reject},
//      after:{...}, changed:[{round_id, before, after}]} (counts may also sit under `counts`, and use
//      select/borderline for advance/hold; `changed_rows` is read too). An invalid scorecard is 400.
//  C3. The preview takes each scoped round's stored topic levels (metric_results: metricKey, level,
//      criteria, confirmed), its final ledger (r1_structured_runs) and no must-have checks, and runs
//      applyScorecard with the draft scorecard; "before" is the stored recommendation.
//  C4. GET /suggest?candidate_id= answers {bot: {id, name, ...} | null, reason: string}. The bot is
//      the live bot attached to the job of the candidate's Ashby application (a candidate whose
//      only application is for JOB_1, attached to BOT_A, gets BOT_A).
//  C5. Error answers carry their code as `error` or `error.code` (`errorCode`).
//  C6. The scorer (S7) stores its applyScorecard inputs in raw.r1.structured: `ratings`
//      (TopicRating[]), `ledger` {topics, rated_part_reached, present, final}, `gate` {checks,
//      must_have_topic_ids, live}, and `reasons` [{code, text}]; a result capped for a missing worker
//      ledger carries reason code `ledger_missing`. The preview answers `agreement_before` and
//      `agreement_after` (counts by agreement word) when the TA decision source is on
//      (CANDIDATE_LIST_MODE=server and the TA decision switch on, list facts of this facts version).
// ═════════════════════════════════════════════════════════════════════════════════════════════

function errorCode(body: any): string | undefined {
  if (typeof body?.error === 'string') return body.error;
  if (typeof body?.error?.code === 'string') return body.error.code;
  if (typeof body?.code === 'string') return body.code;
  return undefined;
}
function rowIds(body: any): string[] {
  const rows = (body?.rows ?? body?.rounds ?? body?.items ?? []) as Row[];
  return rows.map((r) => String(r.round_id ?? r.id)).sort();
}
type Tally = { advance: number; hold: number; reject: number };
function tally(counts: any): Tally {
  const n = (v: unknown) => (typeof v === 'number' ? v : 0);
  return { advance: n(counts?.advance ?? counts?.select), hold: n(counts?.hold ?? counts?.borderline), reject: n(counts?.reject) };
}
function countsOf(body: any, which: 'before' | 'after'): Tally { return tally(body?.[which] ?? body?.counts?.[which]); }
function changedIds(body: any): string[] {
  const rows = (body?.changed ?? body?.changed_rows ?? []) as Row[];
  return rows.map((r) => String(r.round_id ?? r.id)).sort();
}

const VERSION_A = versionIdOf(BOT_A);
const CAND = (n: number) => `d0000000-0000-4000-8000-00000000000${n}`;
const ROUND = (n: number) => `f0000000-0000-4000-8000-00000000000${n}`;
const SESSION = (n: number) => `e1000000-0000-4000-8000-00000000000${n}`;
const ASSESS = (n: number) => `e2000000-0000-4000-8000-00000000000${n}`;
const ROLE_X = 'e3000000-0000-4000-8000-000000000001';

interface Past { n: number; owner: string; bot: string | null; level: number | null; recommendation: string | null; cutShort?: boolean }
const PAST: Past[] = [
  { n: 1, owner: INT1.id, bot: BOT_A, level: 5, recommendation: 'advance' },
  { n: 2, owner: INT1.id, bot: BOT_A, level: 3, recommendation: 'hold' },
  { n: 3, owner: INT2.id, bot: BOT_A, level: 1, recommendation: 'reject' },
  { n: 4, owner: INT1.id, bot: BOT_A, level: null, recommendation: null, cutShort: true },
  { n: 5, owner: INT1.id, bot: BOT_B, level: 4, recommendation: 'advance' },
  { n: 6, owner: INT1.id, bot: null, level: null, recommendation: 'advance' }, // a role-play round
];

function ledgerFor(p: Past): Row {
  return p.cutShort
    ? validLedger(VERSION_A, { rated_part_reached: false, end_reason: 'candidate_left', topics: [{ ...validLedger(VERSION_A).topics[0], status: 'not_reached', first_turn: null, last_turn: null, seconds: 0, follow_ups: 0 }] })
    : validLedger(p.bot === BOT_B ? versionIdOf(BOT_B) : VERSION_A);
}

function world(): Record<string, Row[]> {
  const tables: Record<string, Row[]> = {
    candidates: [], interview_rounds: [], assessments: [], call_sessions: [], interview_round_attempts: [], r1_structured_runs: [],
    roles: [{ id: ROLE_X, interview_kind: 'screening', name: 'Applied AI' }], audit_events: [],
  };
  seedBot(tables, { id: BOT_A, owner: INT1.id, name: 'Applied AI screen', status: 'live' });
  seedBot(tables, { id: BOT_B, owner: INT2.id, name: 'Data screen', status: 'live' });
  for (const p of PAST) {
    tables.candidates!.push({ id: CAND(p.n), owner_id: p.owner, status: 'new', decision_use_blocked_at: null, name: `Candidate ${p.n}`, role_id: null });
    const versionId = p.bot ? versionIdOf(p.bot) : null;
    tables.interview_rounds!.push({
      id: ROUND(p.n), candidate_id: CAND(p.n), kind: 'sales_r1', status: 'completed', created_by: p.owner, attempts_allowed: 2,
      attempts_counted: 1, starts_used: 1, expires_at: '2026-12-30T00:00:00.000Z', created_at: `2026-12-1${p.n}T10:00:00.000Z`,
      r1_bot_id: p.bot, r1_bot_version_id: versionId, r1_bot_resolved_at: p.bot ? `2026-12-1${p.n}T10:05:00.000Z` : null, r1_bot_tie_source: p.bot ? 'job' : null,
      assessment_id: ASSESS(p.n), recommendation: p.recommendation, overall: p.level === null ? null : ((p.level - 1) / 4) * 100,
    });
    tables.call_sessions!.push({ id: SESSION(p.n), candidate_id: CAND(p.n), interview_round_id: ROUND(p.n), mode: 'browser', status: 'completed', external_call_id: `screening-${SESSION(p.n)}` });
    tables.interview_round_attempts!.push({ session_id: SESSION(p.n), round_id: ROUND(p.n), attempt_number: 1, counted: true, outcome: 'complete', created_at: `2026-12-1${p.n}T10:06:00.000Z` });
    const structured = p.bot !== null;
    tables.assessments!.push({
      id: ASSESS(p.n), session_id: SESSION(p.n), candidate_id: CAND(p.n), source: 'r1', schema_version: structured ? 2 : 1,
      score_scale_max: structured ? 5 : 4, scoring_status: p.cutShort ? 'incomplete_evidence' : 'complete',
      recommendation: p.recommendation, overall_score: p.level === null ? null : ((p.level - 1) / 4) * 100, weighted_score_5: p.level,
      metric_results: structured && p.level !== null
        ? [{ metricKey: TOPIC_CORE_1, name: 'System design', kind: 'competency', block: 'core', section_title: 'Experience', status: 'covered', level: p.level, score: p.level, criteria: null, weight: 10000 }]
        : [],
      raw: { r1: { outcome: p.cutShort ? 'too_little_interview' : 'verdict', valid: !p.cutShort, verdict_policy: 'always_acts', agreement: { runs_agree: true },
        ...(structured ? { structured: { schema: 1, bot_id: p.bot, bot_version_id: versionIdOf(p.bot as string), reasons: [], coverage: null, gate: { status: 'not_run' } } } : {}) } },
      created_at: `2026-12-1${p.n}T11:00:00.000Z`,
    });
    if (structured) {
      tables.r1_structured_runs!.push({ session_id: SESSION(p.n), round_id: ROUND(p.n), bot_version_id: versionIdOf(p.bot as string), seq: 9, final: true, ledger: ledgerFor(p), created_at: '2026-12-15T00:00:00.000Z', updated_at: '2026-12-15T00:00:00.000Z' });
    }
  }
  return tables;
}

function appFor(user: AuthUser) {
  return createApp({
    nodeEnv: 'test', webOrigin: 'http://localhost:5173',
    authDeps: { getUser: mockAuthGetUser(user, JWT) }, auditSinkOverride: async () => {},
  });
}

const DRAFT: ScorecardV1Value = { ...validScorecard(), select_min: 95, borderline_min: 60 };

/** What the preview must answer for `scope`: applyScorecard over the stored levels and ledger. */
function expected(scope: Past[]): { before: Tally; after: Tally; changed: string[] } {
  const before: Tally = { advance: 0, hold: 0, reject: 0 };
  const after: Tally = { advance: 0, hold: 0, reject: 0 };
  const changed: string[] = [];
  for (const p of scope) {
    if (p.recommendation) before[p.recommendation as keyof Tally] += 1;
    const outcome = applyScorecard(
      p.level === null ? [] : [{ topic_id: TOPIC_CORE_1, title: 'System design', level: p.level }],
      ledgerFor(p) as never, DRAFT, { checks: [], must_have_topic_ids: [] }, validScript(),
    );
    if (outcome.recommendation) after[outcome.recommendation] += 1;
    if ((outcome.recommendation ?? null) !== p.recommendation) changed.push(ROUND(p.n));
  }
  return { before, after, changed: changed.sort() };
}

let model: ReturnType<typeof stubModel>;

beforeEach(() => {
  botsDb.reset(world());
  setRateLimitStore(new MemoryRateLimitStore());
  vi.stubEnv('R1_ENABLED', 'true');
  vi.stubEnv('R1_STRUCTURED_BUILDER', 'on');
  vi.stubEnv('R1_STRUCTURED_INTERVIEWS', 'on');
  vi.stubEnv('RATE_LIMIT_IP', '100000');
  vi.stubEnv('RATE_LIMIT_DEFAULT', '100000');
  vi.stubEnv('DEEPSEEK_API_KEY', 'test-key-not-real');
  model = stubModel([() => { throw new Error('the calibration called a model'); }]);
});

afterEach(() => {
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
});

describe('fixture sanity (not the builder)', () => {
  it('the draft scorecard changes the interviewer\'s middle round and nothing else', () => {
    const mine = expected(PAST.filter((p) => p.bot === BOT_A && p.owner === INT1.id));
    expect(mine.changed).toEqual([ROUND(2)]);
    expect(mine.before).toEqual({ advance: 1, hold: 1, reject: 0 });
  });
});

describe('past interviews of this bot (design 6.3, V2-M8)', () => {
  it('an interviewer sees only rounds of candidates they own; an admin sees every round of this bot', async () => {
    const mine = await request(appFor(INT1)).get(`/api/r1-bots/${BOT_A}/calibration`).set(AUTH);
    expect(mine.status).toBe(200);
    const mineIds = rowIds(mine.body);
    expect(mineIds).toEqual(expect.arrayContaining([ROUND(1), ROUND(2)]));
    for (const hidden of [ROUND(3), ROUND(5), ROUND(6)]) expect(mineIds).not.toContain(hidden);
    const text = JSON.stringify(mine.body);
    expect(text).not.toContain(CAND(3));
    expect(text).not.toContain('Candidate 3');

    const all = await request(appFor(ADMIN)).get(`/api/r1-bots/${BOT_A}/calibration`).set(AUTH);
    expect(all.status).toBe(200);
    const allIds = rowIds(all.body);
    expect(allIds).toEqual(expect.arrayContaining([ROUND(1), ROUND(2), ROUND(3)]));
    expect(allIds).not.toContain(ROUND(5)); // another bot's round
    expect(allIds).not.toContain(ROUND(6)); // a role-play round
  });

  it('limit 1 answers at most one row; a limit over 200 is never served beyond 200', async () => {
    const one = await request(appFor(ADMIN)).get(`/api/r1-bots/${BOT_A}/calibration?limit=1`).set(AUTH);
    expect(one.status).toBe(200);
    expect(rowIds(one.body).length).toBeLessThanOrEqual(1);
    const big = await request(appFor(ADMIN)).get(`/api/r1-bots/${BOT_A}/calibration?limit=5000`).set(AUTH);
    expect([200, 400]).toContain(big.status);
    if (big.status === 200) expect(rowIds(big.body).length).toBeLessThanOrEqual(200);
  });

  it('another interviewer may not calibrate this bot; a viewer may not either', async () => {
    for (const user of [INT2, VIEWER]) {
      const res = await request(appFor(user)).get(`/api/r1-bots/${BOT_A}/calibration`).set(AUTH);
      expect([403, 404]).toContain(res.status);
      expect(JSON.stringify(res.body)).not.toContain(CAND(1));
    }
  });

  it('reads only: nothing is written and no model is called', async () => {
    const before = JSON.stringify(botsDb.tables);
    await request(appFor(ADMIN)).get(`/api/r1-bots/${BOT_A}/calibration`).set(AUTH);
    expect(JSON.stringify(botsDb.tables)).toBe(before);
    expect(model.calls).toHaveLength(0);
  });
});

describe('the preview (design 6.3)', () => {
  it('interviewer: counts and changed rows equal applyScorecard over their own rounds only', async () => {
    const res = await request(appFor(INT1)).post(`/api/r1-bots/${BOT_A}/calibration/preview`).set(AUTH).send({ scorecard: DRAFT });
    expect(res.status).toBe(200);
    const want = expected(PAST.filter((p) => p.bot === BOT_A && p.owner === INT1.id));
    expect(countsOf(res.body, 'before')).toEqual(want.before);
    expect(countsOf(res.body, 'after')).toEqual(want.after);
    expect(changedIds(res.body)).toEqual(want.changed);
    expect(JSON.stringify(res.body)).not.toContain(ROUND(3));
    expect(JSON.stringify(res.body)).not.toContain(CAND(3));
  });

  it('admin: the same over every round of this bot', async () => {
    const res = await request(appFor(ADMIN)).post(`/api/r1-bots/${BOT_A}/calibration/preview`).set(AUTH).send({ scorecard: DRAFT });
    expect(res.status).toBe(200);
    const want = expected(PAST.filter((p) => p.bot === BOT_A));
    expect(countsOf(res.body, 'before')).toEqual(want.before);
    expect(countsOf(res.body, 'after')).toEqual(want.after);
    expect(changedIds(res.body)).toEqual(want.changed);
  });

  it('the current scorecard changes nothing; a cut-short round stays without a verdict', async () => {
    const res = await request(appFor(INT1)).post(`/api/r1-bots/${BOT_A}/calibration/preview`).set(AUTH).send({ scorecard: validScorecard() });
    expect(res.status).toBe(200);
    expect(changedIds(res.body)).toEqual([]);
    expect(countsOf(res.body, 'after')).toEqual(countsOf(res.body, 'before'));
  });

  it('calls no model and changes no stored verdict', async () => {
    const before = JSON.stringify(botsDb.tables);
    await request(appFor(ADMIN)).post(`/api/r1-bots/${BOT_A}/calibration/preview`).set(AUTH).send({ scorecard: DRAFT });
    expect(model.calls).toHaveLength(0);
    expect(JSON.stringify(botsDb.tables)).toBe(before);
  });

  it.each([
    ['no scorecard', {}],
    ['a scorecard that does not parse', { scorecard: { ...DRAFT, select_min: 200 } }],
    ['a scorecard with an unknown key', { scorecard: { ...DRAFT, extra: 1 } }],
  ])('400 for %s', async (_label, body) => {
    const res = await request(appFor(INT1)).post(`/api/r1-bots/${BOT_A}/calibration/preview`).set(AUTH).send(body);
    expect(res.status).toBe(400);
  });
});

describe('suggest (design 3.2, 3.6, m10)', () => {
  beforeEach(() => {
    seedMapping(botsDb.tables, JOB_1, { kind: 'screening', role_id: ROLE_X });
    seedAttachment(botsDb.tables, BOT_A, JOB_1);
    for (const n of [1, 3]) {
      botsDb.rows('ashby_application_links').push({ id: `link-${n}`, provider: 'ashby', external_application_id: `app-${n}`, external_job_id: JOB_1, candidate_id: CAND(n), lifecycle: 'ready' });
      const candidate = botsDb.rows('candidates').find((c) => c.id === CAND(n)) as Row;
      candidate.role_id = ROLE_X;
    }
  });

  const suggest = (user: AuthUser, candidateId: string) => request(appFor(user)).get(`/api/r1-bots/suggest?candidate_id=${candidateId}`).set(AUTH);

  it('an own candidate whose job has a live bot attached gets that bot, with a reason', async () => {
    const res = await suggest(INT1, CAND(1));
    expect(res.status).toBe(200);
    expect(res.body.bot?.id).toBe(BOT_A);
    expect(typeof res.body.reason).toBe('string');
  });

  it('a candidate with no job gets no bot (the mock call), with a reason', async () => {
    const res = await suggest(INT1, CAND(2));
    expect(res.status).toBe(200);
    expect(res.body.bot).toBeNull();
    expect(typeof res.body.reason).toBe('string');
  });

  it('another interviewer\'s candidate is refused as candidateAccess refuses it (403), and nothing leaks', async () => {
    const res = await suggest(INT1, CAND(3));
    expect(res.status).toBe(403);
    expect(errorCode(res.body)).toBe('access_denied');
    expect(JSON.stringify(res.body)).not.toContain(BOT_A);
  });

  it('an admin may ask for any candidate', async () => {
    const res = await suggest(ADMIN, CAND(3));
    expect(res.status).toBe(200);
    expect(res.body.bot?.id).toBe(BOT_A);
  });

  it('an unknown candidate is 404; a malformed id is 400', async () => {
    expect((await suggest(INT1, 'd0000000-0000-4000-8000-0000000000ff')).status).toBe(404);
    expect((await suggest(INT1, 'not-a-uuid')).status).toBe(400);
  });

  it('a viewer may not ask (interviewer and above)', async () => {
    const res = await suggest(VIEWER, CAND(1));
    expect(res.status).toBe(403);
  });

  it('a bot that is no longer live is never suggested', async () => {
    const a = botsDb.rows('r1_bots').find((b) => b.id === BOT_A) as Row;
    a.status = 'draft';
    const res = await suggest(INT1, CAND(1));
    expect(res.status).toBe(200);
    expect(res.body.bot).toBeNull();
  });
});

// ─────────────────────────────────────────────────────────────────────────────────────────────
// A result the scorer capped for a missing worker ledger (`ledger_missing`): the preview applies the
// same cap, so an unchanged scorecard reproduces every stored verdict, and a capped round is never
// moved off Borderline by any scorecard (a Reject from a confirmed must-have fail stands; cut short
// keeps no verdict).
// ─────────────────────────────────────────────────────────────────────────────────────────────

const Q1 = 't_qual000001';
interface Capped { n: number; level: number; stored: 'advance' | 'hold' | 'reject' | null; capped: boolean; mustHaveFail?: boolean; cutShort?: boolean; ta: 'accepted' | 'rejected' | 'pending' }
const CAPPED: Capped[] = [
  { n: 1, level: 5, stored: 'hold', capped: true, ta: 'accepted' }, // would be Select
  { n: 2, level: 1, stored: 'hold', capped: true, ta: 'rejected' }, // would be Reject
  { n: 3, level: 5, stored: 'reject', capped: true, mustHaveFail: true, ta: 'rejected' },
  { n: 4, level: 5, stored: null, capped: true, cutShort: true, ta: 'pending' },
  { n: 5, level: 3, stored: 'hold', capped: false, ta: 'accepted' },
  { n: 6, level: 5, stored: 'advance', capped: false, ta: 'accepted' },
];

function cappedWorld(): Record<string, Row[]> {
  const tables: Record<string, Row[]> = {
    candidates: [], interview_rounds: [], assessments: [], call_sessions: [], interview_round_attempts: [], r1_structured_runs: [],
    candidate_list_facts: [], audit_events: [],
  };
  seedBot(tables, { id: BOT_A, owner: INT1.id, name: 'Applied AI screen', status: 'live' });
  for (const c of CAPPED) {
    tables.candidates!.push({ id: CAND(c.n), owner_id: INT1.id, status: 'new', decision_use_blocked_at: null, name: `Capped ${c.n}`, role_id: null });
    tables.candidate_list_facts!.push({ candidate_id: CAND(c.n), ta_decision: c.ta, facts_version: factsVersion(), latest_session_id: SESSION(c.n) });
    tables.interview_rounds!.push({
      id: ROUND(c.n), candidate_id: CAND(c.n), kind: 'sales_r1', status: 'completed', created_by: INT1.id, attempts_allowed: 2, attempts_counted: 1,
      starts_used: 1, expires_at: '2026-12-30T00:00:00.000Z', created_at: `2026-12-1${c.n}T10:00:00.000Z`, r1_bot_id: BOT_A,
      r1_bot_version_id: VERSION_A, r1_bot_resolved_at: `2026-12-1${c.n}T10:05:00.000Z`, r1_bot_tie_source: 'job', assessment_id: ASSESS(c.n),
      recommendation: c.stored, overall: null,
    });
    tables.call_sessions!.push({ id: SESSION(c.n), candidate_id: CAND(c.n), interview_round_id: ROUND(c.n), mode: 'browser', status: 'completed', external_call_id: `screening-${SESSION(c.n)}` });
    const ratings = [{ topic_id: TOPIC_CORE_1, title: 'System design', level: c.level }];
    const ledger = c.cutShort
      ? { topics: [{ topic_id: TOPIC_CORE_1, status: 'not_reached', block: 'core' }], rated_part_reached: false, present: false, final: false }
      : { topics: [{ topic_id: TOPIC_CORE_1, status: 'covered', block: 'core' }], rated_part_reached: true, present: !c.capped, final: !c.capped };
    const gate = c.mustHaveFail
      ? { checks: [{ topic_id: Q1, title: 'Notice period', result: 'not_met', confirmed: true }], must_have_topic_ids: [Q1], live: { status: 'failed', failed_topic_id: Q1, confirmed: true } }
      : { checks: [], must_have_topic_ids: [], live: null };
    const reasons = [
      ...(c.mustHaveFail ? [{ code: 'must_have_not_met', text: 'Did not meet: Notice period' }] : []),
      ...(c.cutShort ? [{ code: 'too_little_interview', text: 'Cut short' }] : [{ code: 'score', text: 'Score' }]),
      ...(c.capped ? [{ code: 'ledger_missing', text: 'The interview record was incomplete.' }] : []),
    ];
    tables.assessments!.push({
      id: ASSESS(c.n), session_id: SESSION(c.n), candidate_id: CAND(c.n), source: 'r1', schema_version: 2, score_scale_max: 5,
      scoring_status: c.cutShort ? 'incomplete_evidence' : 'complete', recommendation: c.stored, overall_score: c.cutShort ? null : ((c.level - 1) / 4) * 100,
      weighted_score_5: c.cutShort ? null : c.level,
      metric_results: [{ metricKey: TOPIC_CORE_1, name: 'System design', kind: 'competency', block: 'core', status: ledger.topics[0]!.status, level: c.cutShort ? null : c.level, criteria: null, weight: 10000 }],
      raw: { r1: { outcome: c.cutShort ? 'too_little_interview' : 'verdict', valid: !c.cutShort, verdict_policy: 'always_acts', agreement: { runs_agree: true },
        structured: { schema: 1, bot_id: BOT_A, bot_version_id: VERSION_A, ratings, ledger, gate, reasons, coverage: null, transcript_audit: { flags: [] } } } },
      created_at: `2026-12-1${c.n}T11:00:00.000Z`,
    });
  }
  return tables;
}

function agreementOf(body: any, which: 'before' | 'after'): unknown {
  const key = `agreement_${which}`;
  return key in (body ?? {}) ? body[key] : body?.counts?.[key];
}

describe('preview of results capped for a missing worker ledger', () => {
  beforeEach(() => {
    botsDb.reset(cappedWorld());
    vi.stubEnv('CANDIDATE_LIST_MODE', 'server');
    // The candidate's own withdrawals (0198 candidate_ta_decisions): none here.
    botsDb.rpcOverride.set('candidate_ta_decisions', () => ({ data: [], error: null }));
  });
  const preview = (scorecard: ScorecardV1Value) => request(appFor(ADMIN)).post(`/api/r1-bots/${BOT_A}/calibration/preview`).set(AUTH).send({ scorecard });

  it('fixture sanity: without the cap, an unchanged scorecard would move the capped Select and Reject', () => {
    for (const c of CAPPED.filter((x) => x.capped && !x.mustHaveFail && !x.cutShort)) {
      const raw = applyScorecard([{ topic_id: TOPIC_CORE_1, level: c.level }], { topics: [{ topic_id: TOPIC_CORE_1, status: 'covered' }], rated_part_reached: true }, validScorecard(), { checks: [], must_have_topic_ids: [] });
      expect(raw.recommendation).not.toBe('hold');
    }
  });

  it('an unchanged scorecard reproduces every stored verdict: before == after, no changed row, equal agreement counts', async () => {
    const res = await preview(validScorecard());
    expect(res.status).toBe(200);
    expect(changedIds(res.body)).toEqual([]);
    expect(countsOf(res.body, 'after')).toEqual(countsOf(res.body, 'before'));
    expect(countsOf(res.body, 'before')).toEqual({ advance: 1, hold: 3, reject: 1 });
    const before = agreementOf(res.body, 'before');
    expect(before).not.toBeNull();
    expect(before).toBeDefined();
    expect(agreementOf(res.body, 'after')).toEqual(before);
  });

  it.each([
    ['a lenient scorecard', { ...validScorecard(), select_min: 50, borderline_min: 20 }],
    ['a strict scorecard', { ...validScorecard(), select_min: 95, borderline_min: 90 }],
    ['no coverage needed and no strong-no cap', { ...validScorecard(), select_needs_coverage_pct: 0, strong_no_caps_at_borderline: false }],
  ])('with %s a capped round never leaves Borderline; the must-have Reject and the cut-short round stay', async (_label, scorecard) => {
    const res = await preview(scorecard as ScorecardV1Value);
    expect(res.status).toBe(200);
    const moved = changedIds(res.body);
    for (const c of CAPPED.filter((x) => x.capped)) expect(moved, `round ${c.n} moved`).not.toContain(ROUND(c.n));
  });
});

describe('the calibration read selects only what it uses from raw (no whole structured object)', () => {
  it('neither the rows read nor the preview asks for raw, raw->r1 or the whole raw->r1->structured', async () => {
    await request(appFor(ADMIN)).get(`/api/r1-bots/${BOT_A}/calibration`).set(AUTH);
    await request(appFor(ADMIN)).post(`/api/r1-bots/${BOT_A}/calibration/preview`).set(AUTH).send({ scorecard: DRAFT });
    const selects = botsDb.queries.filter((q) => q.table === 'assessments' && q.op === 'select').map((q) => q.select ?? '*');
    expect(selects.length).toBeGreaterThan(0);
    for (const select of selects) {
      const columns = select.split(',').map((t) => t.trim().replace(/^[A-Za-z0-9_]+:(?!:)/, ''));
      for (const column of columns) {
        expect(['*', 'raw', 'raw->r1', 'raw->r1->structured'], `assessments select "${select}"`).not.toContain(column);
      }
    }
  });
});

describe('suggest for a candidate nobody owns yet', () => {
  const UNOWNED = 'd0000000-0000-4000-8000-000000000009';
  beforeEach(() => {
    seedMapping(botsDb.tables, JOB_1, { kind: 'screening' });
    seedAttachment(botsDb.tables, BOT_A, JOB_1);
    botsDb.rows('candidates').push({ id: UNOWNED, owner_id: null, status: 'new', decision_use_blocked_at: null, name: 'Nobody owns me', role_id: null });
    botsDb.rows('ashby_application_links').push({ id: 'link-9', provider: 'ashby', external_application_id: 'app-9', external_job_id: JOB_1, candidate_id: UNOWNED, lifecycle: 'ready', created_at: '2026-12-20T00:00:00.000Z' });
  });

  it('an interviewer gets the suggestion (200); the candidate is not claimed and nothing is written', async () => {
    const before = JSON.stringify(botsDb.tables);
    const res = await request(appFor(INT1)).get(`/api/r1-bots/suggest?candidate_id=${UNOWNED}`).set(AUTH);
    expect(res.status).toBe(200);
    expect(res.body.bot?.id).toBe(BOT_A);
    expect(botsDb.rows('candidates').find((c) => c.id === UNOWNED)!.owner_id).toBeNull();
    expect(botsDb.writes).toEqual([]);
    expect(JSON.stringify(botsDb.tables)).toBe(before);
  });

  it('a candidate owned by another interviewer is still refused; an admin may ask for any', async () => {
    expect((await request(appFor(INT2)).get(`/api/r1-bots/suggest?candidate_id=${CAND(1)}`).set(AUTH)).status).toBe(403);
    expect((await request(appFor(ADMIN)).get(`/api/r1-bots/suggest?candidate_id=${UNOWNED}`).set(AUTH)).status).toBe(200);
  });
});
