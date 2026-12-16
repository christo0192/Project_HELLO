/**
 * candidate-list-fixture.ts — one made-up workspace that covers every state the
 * Candidates list derives (M045 S9).
 *
 * Every stored status, every phone engagement state and the reasons that change a
 * display key, every review state (reviewed, not reviewed, nothing to review,
 * appeal-blocked), every intake type (resume, phone, an R1 public booking link, a
 * dashboard upload, none), every resume-review value, an arriving shell of each
 * kind, an R1 assessment the list must skip, a re-screen, a candidate with no
 * assessment, every Ashby job state (Live, Paused, Out of sync, archived, unknown,
 * a newest link with no mapping), dials that count and dials that do not, a
 * malformed attempts payload and an unknown engagement state.
 *
 * Shared by the legacy list snapshot (candidates-list-legacy-snapshot.test.ts)
 * and the read model parity tests (candidate-facts-parity.test.ts), so both
 * prove their claims over the same rows. Names, emails and numbers are invented.
 */
import type { ScaleDb, Row } from './scale-db.js';

export const FIXTURE_OWNER = '0a000000-0000-4000-8000-000000000001';
export const FIXTURE_OTHER_OWNER = '0a000000-0000-4000-8000-000000000002';
export const FIXTURE_ROLE = '0b000000-0000-4000-8000-000000000001';
export const FIXTURE_REVIEWER = '0a000000-0000-4000-8000-000000000003';

export const MAP_ENABLED = '0c000000-0000-4000-8000-000000000001';
export const MAP_PAUSED = '0c000000-0000-4000-8000-000000000002';
export const MAP_DRIFT = '0c000000-0000-4000-8000-000000000003';
export const MAP_ARCHIVED = '0c000000-0000-4000-8000-000000000004';
export const MAP_WEIRD = '0c000000-0000-4000-8000-000000000005';

export const fcid = (i: number): string => `0d000000-0000-4000-8000-${String(i).padStart(12, '0')}`;
const sid = (i: number, k = 0): string => `0e000000-0000-4000-8000-${String(i * 10 + k).padStart(12, '0')}`;
const lid = (i: number, k = 0): string => `0f000000-0000-4000-8000-${String(i * 10 + k).padStart(12, '0')}`;
const eid = (i: number, k = 0): string => `1a000000-0000-4000-8000-${String(i * 10 + k).padStart(12, '0')}`;
const aid = (i: number, k = 0): string => `1b000000-0000-4000-8000-${String(i * 10 + k).padStart(12, '0')}`;
const ROUND = '1c000000-0000-4000-8000-000000000001';

/** Minute offsets from a fixed day, so every timestamp is stable. */
export const fiso = (minute: number): string => new Date(Date.UTC(2026, 10, 20) + minute * 60_000).toISOString();

export const FIXTURE_CANDIDATE_COUNT = 27;

/**
 * Rubric filter (0183): the ratings `assessment_rubrics` answers, by assessment id. Candidate 9's
 * latest assessment is rated; candidate 17's OLDER assessment is rated but its latest is not (the
 * row shows null); candidate 15's R1 assessment is rated but the phone one is the latest (null);
 * candidate 11 is decision-blocked, so its ratings are never even read; the rest have none.
 * Definitions are made-up 12-hex fingerprints.
 */
export const FIXTURE_RUBRICS: Record<string, unknown> = {
  [aid(9, 0)]: { role_id: FIXTURE_ROLE, ratings: { communication: [3, 'a1b2c3d4e5f6'], objection_handling: [null, '0123456789ab'] } },
  [aid(17, 0)]: { role_id: FIXTURE_ROLE, ratings: { communication: [2, 'a1b2c3d4e5f6'] } },
  [aid(15, 1)]: { role_id: FIXTURE_ROLE, ratings: { communication: [4, 'a1b2c3d4e5f6'] } },
  [aid(11, 0)]: { role_id: FIXTURE_ROLE, ratings: { communication: [1, 'a1b2c3d4e5f6'] } },
};

/**
 * TA decision (0198): what `candidate_ta_decisions` answers, by session id (the rule itself is proved in SQL,
 * candidate_ta_decision_assert.sql). The shown recommendations cover every value: candidate 9 (advance)
 * accepted, 10 (advance) pending, 17 (advance, its newer session) untracked (no row), 4 (hold) rejected, 15
 * (hold) pending. Decoys the list must never read: candidate 17's OLDER session and candidate 15's R1 session
 * (not the latest phone assessment), and candidate 11's (decision-blocked: never asked).
 */
export const FIXTURE_TA: Record<string, 'accepted' | 'rejected' | 'pending'> = {
  [sid(9, 0)]: 'accepted',
  [sid(10, 0)]: 'pending',
  [sid(4, 0)]: 'rejected',
  [sid(15, 0)]: 'pending',
  [sid(17, 0)]: 'rejected',
  [sid(15, 1)]: 'accepted',
  [sid(11, 0)]: 'rejected',
};

/**
 * Candidate groups (0207): what `candidate_ashby_positions` answers, by candidate (the rule itself is proved
 * in SQL, candidate_list_groups_assert.sql). Every position and its effect on the group: 9 (advance) is
 * advanced in Ashby (group advanced, not select), 10 (stored advanced) hired (hired), 4 (hold) archived
 * (borderline: an archived candidate goes back to Christy's result), 19 (queued, no verdict) archived
 * (disconnected / archived_unscreened), 3 (no answer) archived (still no_response), 2 and 17 in or before
 * Hello Christy, 15 not placeable (null: no Ashby position). Every other candidate has no tracked
 * application (no row).
 */
export const FIXTURE_POSITIONS: Record<string, 'christy_or_before' | 'advanced' | 'hired' | 'archived' | null> = {
  [fcid(9)]: 'advanced',
  [fcid(10)]: 'hired',
  [fcid(4)]: 'archived',
  [fcid(19)]: 'archived',
  [fcid(3)]: 'archived',
  [fcid(2)]: 'christy_or_before',
  [fcid(17)]: 'christy_or_before',
  [fcid(15)]: null,
};

/**
 * The RPCs as 0183, 0198 and 0207 answer them: the ratings of each known assessment id asked for, and the TA
 * decision of each known session id asked for. Every other RPC fails.
 */
export function fixtureRpc(name: string, args: unknown): { data: unknown; error: unknown } {
  if (name === 'candidate_ta_decisions') {
    const sessions = ((args as { p_session_ids?: unknown })?.p_session_ids ?? []) as string[];
    return {
      data: sessions.filter((id) => FIXTURE_TA[id] !== undefined).map((id) => ({
        session_id: id, application_link_id: null, ta_decision: FIXTURE_TA[id], archive_reason_type: null, archive_reason_text: null,
      })),
      error: null,
    };
  }
  if (name === 'candidate_ashby_positions') {
    const ids = ((args as { p_candidate_ids?: unknown })?.p_candidate_ids ?? []) as string[];
    return {
      data: ids.filter((id) => id in FIXTURE_POSITIONS).map((id) => ({
        candidate_id: id, application_link_id: null, ashby_position: FIXTURE_POSITIONS[id],
      })),
      error: null,
    };
  }
  if (name !== 'assessment_rubrics') {
    return { data: null, error: { message: `rpc ${name} is not stubbed`, details: '', hint: '', code: 'PGRST202' } };
  }
  const ids = ((args as { p_assessment_ids?: unknown })?.p_assessment_ids ?? []) as string[];
  return {
    data: ids.filter((id) => FIXTURE_RUBRICS[id] !== undefined).map((id) => ({ assessment_id: id, rubric: FIXTURE_RUBRICS[id] })),
    error: null,
  };
}

/** Seed the fixture into an empty engine. Returns the candidate ids. */
export function seedCandidateListFixture(engine: ScaleDb): string[] {
  const t = engine.tables;
  t.candidates = [];
  t.assessments = [];
  t.call_sessions = [];
  t.phone_review_marks = [];
  t.ashby_application_links = [];
  t.phone_engagements = [];
  engine.rpc = fixtureRpc;
  t.ashby_job_mappings = [
    { id: MAP_ENABLED, status: 'enabled', archived_at: null },
    { id: MAP_PAUSED, status: 'paused', archived_at: null },
    { id: MAP_DRIFT, status: 'drift', archived_at: null },
    { id: MAP_ARCHIVED, status: 'enabled', archived_at: fiso(5) },
    { id: MAP_WEIRD, status: 'weird', archived_at: null },
  ];

  const candidate = (i: number, over: Row = {}): void => {
    t.candidates!.push({
      id: fcid(i),
      name: `Made Up ${i}`,
      email: `made.up.${i}@example.test`,
      // An obviously invalid range (+91 then 0: no Indian mobile starts with 0), never dialable.
      phone_e164: `+9100000000${String(i).padStart(2, '0')}`,
      phone_valid: true,
      skills: ['sales'],
      experience_years: i % 7,
      status: 'queued',
      role_id: FIXTURE_ROLE,
      created_at: fiso(1000 + i),
      decision_use_blocked_at: null,
      resume_id: null,
      owner_id: FIXTURE_OWNER,
      ...over,
    });
  };
  const session = (i: number, k: number, over: Row = {}): void => {
    t.call_sessions!.push({ id: sid(i, k), candidate_id: fcid(i), interview_round_id: null, status: 'completed', ...over });
  };
  const assessment = (i: number, k: number, over: Row = {}): void => {
    t.assessments!.push({
      id: aid(i, k), candidate_id: fcid(i), session_id: sid(i, k), overall_score: 50, recommendation: 'hold',
      created_at: fiso(2000 + i * 10 + k), ...over,
    });
  };
  const mark = (i: number, k: number): void => {
    t.phone_review_marks!.push({ session_id: sid(i, k), candidate_id: fcid(i), reviewed_by: FIXTURE_REVIEWER, reviewed_at: fiso(3000 + i) });
  };
  const link = (i: number, k: number, over: Row & { ingestion?: string | null } = {}): void => {
    const { ingestion, ...rest } = over;
    t.ashby_application_links!.push({
      id: lid(i, k), candidate_id: fcid(i), provider: 'ashby', updated_at: fiso(1500 + i * 10 + k),
      job_mapping_id: MAP_ENABLED, intake_type: 'resume_parsing',
      ashby_resume_ingestions: ingestion === undefined || ingestion === null ? [] : [{ state: ingestion }],
      ...rest,
    });
  };
  const attempt = (over: Row = {}): Row => ({
    state: 'ended', abandon_reason: null, outcome_class: 'no_answer', admitted_at: fiso(4000), answered_at: null, ...over,
  });
  const engagement = (i: number, k: number, state: string, reason: string | null, attempts: unknown, over: Row = {}): void => {
    t.phone_engagements!.push({
      id: eid(i, k), candidate_id: fcid(i), cycle_number: 1, created_at: fiso(3500 + i * 10 + k), state, state_reason: reason,
      phone_call_attempts: attempts, ...over,
    });
  };

  // 0: new, nothing else at all.
  candidate(0, { status: 'new' });
  // 1: queued, never dialled, a dashboard upload (resume on file, no link).
  candidate(1, { resume_id: '2a000000-0000-4000-8000-000000000001' });
  // 2: queued, dialling now, a phone intake on a Live job.
  candidate(2);
  link(2, 0, { intake_type: 'phone_parsing', ingestion: 'queued' });
  engagement(2, 0, 'dialing', null, [attempt({ state: 'admitted', outcome_class: null, admitted_at: fiso(4100) })]);
  // 3: no answer after every attempt; infra deferral and provider error do not count.
  candidate(3);
  link(3, 0, { ingestion: 'ready', job_mapping_id: MAP_DRIFT });
  engagement(3, 0, 'abandoned_no_answer', 'no_answer_budget_exhausted', [
    attempt({ admitted_at: fiso(4200) }), attempt({ admitted_at: fiso(4300) }), attempt({ admitted_at: fiso(4400) }),
    attempt({ state: 'abandoned', abandon_reason: 'infra_deferred', outcome_class: null, admitted_at: fiso(4500) }),
    attempt({ outcome_class: 'provider_error', admitted_at: fiso(4600) }),
  ]);
  // 4: dropped before screening (failed / screening_abandoned): its own key for staff, phone_failed for a viewer.
  candidate(4, { status: 'screening' });
  session(4, 0);
  assessment(4, 0, { overall_score: 40, recommendation: 'hold' });
  engagement(4, 0, 'failed', 'screening_abandoned', [attempt({ outcome_class: 'completed', answered_at: fiso(4700) })]);
  // 5: phone screen failed for another reason.
  candidate(5);
  engagement(5, 0, 'failed', 'assessment_aborted', [attempt({ outcome_class: 'disconnected', answered_at: fiso(4800) })]);
  // 6: wrong number.
  candidate(6);
  engagement(6, 0, 'wrong_number', 'wrong_number', [attempt({ outcome_class: 'wrong_number', answered_at: fiso(4900) })]);
  // 7: opted out.
  candidate(7);
  engagement(7, 0, 'opted_out', 'candidate_opt_out', [attempt({ outcome_class: 'opt_out', answered_at: fiso(5000) })]);
  // 8: cancelled by HR; an unanswered cancelled attempt does not count.
  candidate(8);
  engagement(8, 0, 'cancelled', 'hr_cancelled', [attempt({ outcome_class: 'cancelled', admitted_at: fiso(5100) })]);
  // 9: screened, reviewed, a resume intake read in full, on a Paused job.
  candidate(9, { status: 'screened' });
  link(9, 0, { ingestion: 'ready', job_mapping_id: MAP_PAUSED });
  session(9, 0);
  assessment(9, 0, { overall_score: 82, recommendation: 'advance' });
  mark(9, 0);
  engagement(9, 0, 'completed', null, [attempt({ outcome_class: 'completed', answered_at: fiso(5200), admitted_at: fiso(5200) })]);
  // 10: advanced (settled), whatever a later failed phone cycle says.
  candidate(10, { status: 'advanced' });
  session(10, 0);
  assessment(10, 0, { overall_score: 90, recommendation: 'advance' });
  engagement(10, 0, 'failed', 'assessment_aborted', [attempt({ outcome_class: 'disconnected', answered_at: fiso(5300) })]);
  // 11: rejected and appeal-blocked: no recommendation, no score, nothing to review.
  candidate(11, { status: 'rejected', decision_use_blocked_at: fiso(5400) });
  session(11, 0);
  assessment(11, 0, { overall_score: 20, recommendation: 'reject' });
  // 12: consent declined.
  candidate(12, { status: 'consent_declined' });
  // 13: an arriving resume shell (no name yet, resume being scanned).
  candidate(13, { name: null, email: null, phone_e164: null, phone_valid: false });
  link(13, 0, { ingestion: 'scanning' });
  // 14: an arriving phone shell (blank name, phone intake).
  candidate(14, { name: '   ', email: null });
  link(14, 0, { intake_type: 'phone_parsing' });
  // 15: an R1 assessment is newer, but the phone one is the list's latest.
  candidate(15, { status: 'screened' });
  session(15, 0);
  assessment(15, 0, { overall_score: 55, recommendation: 'hold' });
  mark(15, 0);
  session(15, 1, { interview_round_id: ROUND });
  assessment(15, 1, { overall_score: 10, recommendation: 'reject' });
  // 16: only an R1 assessment: unassessed on the list.
  candidate(16, { status: 'screened' });
  session(16, 0, { interview_round_id: ROUND });
  assessment(16, 0, { overall_score: 77, recommendation: 'advance' });
  // 17: a re-screen: the newer scorecard is not reviewed; a live cycle beats a newer terminal one.
  candidate(17, { status: 'screened' });
  session(17, 0);
  session(17, 1);
  assessment(17, 0, { overall_score: 61, recommendation: 'hold' });
  mark(17, 0);
  assessment(17, 1, { overall_score: 71, recommendation: 'advance' });
  link(17, 0, { ingestion: 'ready' });
  link(17, 1, { ingestion: 'ready', updated_at: fiso(1800) });
  engagement(17, 0, 'in_call', null, [attempt({ state: 'human', outcome_class: null, answered_at: fiso(5500), admitted_at: fiso(5500) })], { application_link_id: lid(17, 0) });
  engagement(17, 1, 'completed', null, [attempt({ outcome_class: 'completed', answered_at: fiso(5600), admitted_at: fiso(5600) })], { cycle_number: 2, created_at: fiso(5600), application_link_id: lid(17, 1) });
  // 18: the newest link names no mapping and is an R1 public booking: no job, no intake.
  candidate(18);
  link(18, 0, { ingestion: 'ready', job_mapping_id: MAP_ENABLED });
  link(18, 1, { job_mapping_id: null, intake_type: 'r1_public_booking', updated_at: fiso(1900) });
  // 19: an archived mapping; a resume that needs a person.
  candidate(19);
  link(19, 0, { ingestion: 'failed_review', job_mapping_id: MAP_ARCHIVED });
  // 20: a mapping status the code does not know; a cancelled resume.
  candidate(20);
  link(20, 0, { ingestion: 'cancelled', job_mapping_id: MAP_WEIRD });
  // 21: an unusable recommendation and score, and a scorecard naming no session.
  candidate(21, { status: 'screened' });
  assessment(21, 0, { session_id: null, overall_score: 'abc', recommendation: 'maybe' });
  // 22: another owner's candidate (an interviewer must not see it).
  candidate(22, { owner_id: FIXTURE_OTHER_OWNER });
  // 23: a malformed attempts payload: the dial count is unknown.
  candidate(23);
  engagement(23, 0, 'awaiting_retry', null, 'not-an-array');
  // 24: a reason outside the allowlist is never echoed.
  candidate(24);
  engagement(24, 0, 'failed', 'free text the list must not show', [attempt({ outcome_class: 'busy', admitted_at: fiso(5700) })]);
  // 25: an engagement state the code does not know.
  candidate(25);
  engagement(25, 0, 'bogus', null, []);
  // 26: a resume being structured, named already (not a shell), a reconnect that rang.
  candidate(26, { status: 'screening' });
  link(26, 0, { ingestion: 'structuring' });
  engagement(26, 0, 'reconnecting', null, [
    attempt({ outcome_class: 'disconnected', answered_at: fiso(5800), admitted_at: fiso(5800) }),
    attempt({ state: 'abandoned', abandon_reason: null, outcome_class: null, admitted_at: fiso(5900) }),
  ]);

  return t.candidates!.map((c) => c.id as string);
}
