/**
 * M036 S23 (voice PHONE_EARLY_ANSWER_MAPPING) x S22 (PHONE_ANSWER_ASSEMBLY):
 * the API's evidence count reads a skipped question and a carried split
 * answer through ONE reader each, and credits each to the right question.
 *
 * The rows are not hand-written: app/voice-livekit/tests/fixtures/
 * m036_s23_progress_rows.json is what the real voice coordinator commits for
 * one synthetic ten-question call (tests/test_m036_early_answers_integration.py
 * asserts the worker's rows equal the fixture, arm by arm). In that call the
 * candidate volunteers the location on q4, so S23 skips q9 at q8's boundary:
 * 0086 files q9 as its own `volunteered_with_evidence` coverage row
 * (`q:q8:coverage:<md5>`). q8's answer is also split after its commit read the
 * text, so S22 carries the split onto q10's boundary and names q8 (plan index
 * 7) in q10's source id (`q:q10:cv1:9:7`), even though the row just below q10
 * by index is q9's coverage row.
 *
 * What is pinned:
 *   * the skip counts for q9 (index 8) through ANSWERED_DISPOSITIONS, once;
 *   * the carried words are credited to q8 (their named owner), never to the
 *     skipped q9 and never to q10 itself, by the marker AND by the inherited
 *     shape inference (which skips coverage rows), so both readers agree;
 *   * PHONE_SCORE_CARRIED_ANSWERS off (or the master off): the read and the
 *     count are the inherited ones, and the S23-off rows count as before.
 *
 * Offline: Supabase, the LLM runner, the scorecard store, the notification
 * intent and the Ashby observer are mocked (same harness as
 * phone-carried-credit.test.ts).
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { runAssessment, injectAssessmentRunner } from '../services/assessment.js';
import { ANSWERED_DISPOSITIONS, carriedAnswerOwners } from '../lib/scorecards/evidence.js';
import type { RoleScorecardVersion, ScorecardMetricModelResult } from '../lib/scorecards/contracts.js';

const {
  mockFrom, runClaudeJSONWithProvenance, insertNotificationIntent, observeAshbyCompletion, loadActiveRoleScorecard,
} = vi.hoisted(() => ({
  mockFrom: vi.fn(), runClaudeJSONWithProvenance: vi.fn(), insertNotificationIntent: vi.fn(),
  observeAshbyCompletion: vi.fn(), loadActiveRoleScorecard: vi.fn(),
}));

vi.mock('../lib/supabase.js', () => ({ supabase: { from: (...args: unknown[]) => mockFrom(...args) } }));
vi.mock('../lib/claude.js', () => ({ runClaudeJSONWithProvenance }));
vi.mock('../lib/notification-intent.js', () => ({ insertNotificationIntent }));
vi.mock('../integrations/ashby/completion-observer.js', () => ({ observeAshbyCompletion }));
vi.mock('../lib/scorecards/store.js', () => ({ loadActiveRoleScorecard }));

interface ProgressRow {
  question_key: string;
  question_index: number;
  source_event_id: string;
  turn_count: number;
  disposition: string;
}
interface Fixture {
  plan_question_count: number;
  s23_on: { rows: ProgressRow[] };
  s23_child_off: { rows: ProgressRow[] };
  all_off: { rows: ProgressRow[] };
}
const FIXTURE: Fixture = JSON.parse(readFileSync(fileURLToPath(
  new URL('../../../voice-livekit/tests/fixtures/m036_s23_progress_rows.json', import.meta.url)), 'utf8'));

const CHAIN = ['select', 'insert', 'update', 'upsert', 'delete', 'eq', 'neq', 'in', 'is', 'order', 'limit', 'single',
  'maybeSingle'] as const;
interface Call { table: string; method: string; args: unknown[] }
type Result = { data: unknown; error: unknown };
let calls: Call[] = [];
let defaults = new Map<string, Result>();
const ok = (data: unknown): Result => ({ data, error: null });
const callsFor = (table: string, method?: string) =>
  calls.filter((c) => c.table === table && (method === undefined || c.method === method));

mockFrom.mockImplementation((table: string) => {
  const cfg = defaults.get(table) ?? { data: null, error: null };
  const builder: Record<string, unknown> = {};
  for (const m of CHAIN) {
    builder[m] = (...args: unknown[]) => {
      calls.push({ table, method: m, args: m === 'insert' ? JSON.parse(JSON.stringify(args)) : args });
      return builder;
    };
  }
  builder.then = (resolveFn: (v: unknown) => unknown) => Promise.resolve(cfg).then(resolveFn);
  builder.catch = (rejectFn: (e: unknown) => unknown) => Promise.resolve(cfg).catch(rejectFn);
  return builder;
});

const SESSION_ID = '5a23e0a1-0000-4000-8000-0000000000b1';
const CANDIDATE_ID = '00000000-0000-4000-8000-0000000000b2';
const ROLE_ID = '00000000-0000-4000-8000-0000000000b3';
const rubric = { 1: 'Poor', 2: 'Average', 3: 'Good', 4: 'Excellent' } as const;
const activeScorecard: RoleScorecardVersion = {
  id: 'ver-1', roleId: ROLE_ID, version: 1, configurationHash: 'b'.repeat(64),
  metrics: [5000, 3000, 2000].map((weightBps, index) => ({
    id: `metric-${index}`, libraryMetricId: `library-${index}`, key: `metric_${index + 1}`, name: `Metric ${index + 1}`,
    instruction: 'Use direct transcript evidence.', rubric, weightBps, displayOrder: index,
  })),
};
const modelResults = (scores: Array<1 | 2 | 3 | 4>): ScorecardMetricModelResult[] => scores.map((score, index) => ({
  configMetricId: `metric-${index}`, score, evidenceStatus: 'scored', rationale: 'Grounded in the transcript.',
  evidenceRefs: ['turn:1'],
}));

/** The production read selects no question_key (assessment.ts readEvidenceMeasurement). */
const productionShape = (rows: readonly ProgressRow[]) =>
  rows.map((row) => {
    const copy: Partial<ProgressRow> = { ...row };
    delete copy.question_key;
    return copy;
  });
/** A variant of the fixture: the split's owner q8 left unanswered (its own reply only the fragment). */
const withOwnerUnanswered = (rows: readonly ProgressRow[]) =>
  rows.map((row) => (row.question_key === 'q8' ? { ...row, disposition: 'asked_unanswered' } : row));
/** The same rows as an S22-off worker writes them: no provenance marker. */
const unmarked = (rows: readonly ProgressRow[]) =>
  rows.map((row) => ({ ...row, source_event_id: row.source_event_id.replace(/:cv1:\d+:[\d.]+$/, '') }));

function session() {
  return { id: SESSION_ID, candidate_id: CANDIDATE_ID, owner_id: null, role_id: ROLE_ID, status: 'completed',
    terminal_reason: 'conversation_complete', external_call_id: `phone-${SESSION_ID}`,
    started_at: '2026-11-29T10:00:00.000Z' };
}
const insertPayloads = () => callsFor('assessments', 'insert').map((c) => c.args[0] as Record<string, unknown>);
const progressSelects = () => callsFor('phone_session_progress', 'select').map((c) => c.args[0]);

async function measure(rows: readonly unknown[], env: Record<string, string>) {
  calls = [];
  vi.unstubAllEnvs();
  for (const name of ['PHONE_M036_BUNDLE', 'PHONE_SCORE_CARRIED_ANSWERS', 'PHONE_SCORE_STT_AWARE',
    'PHONE_DATED_ROLE_FACTS']) vi.stubEnv(name, 'off');
  for (const [k, v] of Object.entries(env)) vi.stubEnv(k, v);
  defaults.set('phone_session_progress', ok(rows));
  await runAssessment(SESSION_ID, { source: 'phone' });
  const payload = insertPayloads()[0] ?? {};
  return { answered: payload.evidence_answered, planned: payload.evidence_planned, select: progressSelects()[0] };
}

const FLAGS_ON = { PHONE_M036_BUNDLE: 'on', PHONE_SCORE_CARRIED_ANSWERS: 'on' };
const CHILD_OFF = { PHONE_M036_BUNDLE: 'on', PHONE_SCORE_CARRIED_ANSWERS: 'off' };
const MASTER_OFF = { PHONE_M036_BUNDLE: 'off', PHONE_SCORE_CARRIED_ANSWERS: 'on' };

beforeEach(() => {
  vi.clearAllMocks();
  injectAssessmentRunner(null);
  calls = [];
  defaults = new Map();
  defaults.set('call_sessions', ok(session()));
  defaults.set('transcript_turns', ok([
    { speaker: 'bot', text: 'Have you worked day shifts before?' },
    { speaker: 'candidate', text: 'Yes, and I am staying near the office.' },
  ]));
  defaults.set('candidates', ok({ name: 'Asha', parsed: null, decision_use_blocked_at: null }));
  defaults.set('roles', ok({ title: 'Advisor', required_skills: [] }));
  defaults.set('assessments', ok({ id: 'fresh-row' }));
  defaults.set('phone_session_plans', ok({ question_count: FIXTURE.plan_question_count }));
  insertNotificationIntent.mockResolvedValue(undefined);
  observeAshbyCompletion.mockResolvedValue(undefined);
  loadActiveRoleScorecard.mockResolvedValue(activeScorecard);
  runClaudeJSONWithProvenance.mockResolvedValue({ data: { results: modelResults([3, 3, 3]) },
    requestedModel: 'deepseek-v4-pro' });
});

afterEach(() => { vi.unstubAllEnvs(); injectAssessmentRunner(null); });

describe('the worker fixture (S23 skip next to an S22-carried split)', () => {
  it('has the shape the voice integration test pins', () => {
    const on = FIXTURE.s23_on.rows;
    expect(on.map((r) => r.question_index)).toEqual([0, 1, 2, 3, 4, 5, 6, 7, 8, 9]);
    const q9 = on.find((r) => r.question_key === 'q9');
    expect(q9).toMatchObject({ question_index: 8, disposition: 'volunteered_with_evidence' });
    expect(q9?.source_event_id).toMatch(/^q:q8:coverage:[0-9a-f]{32}$/);
    expect(on.find((r) => r.question_key === 'q10')).toMatchObject({
      question_index: 9, source_event_id: 'q:q10:cv1:9:7', turn_count: 3 });
    // S23 off: q9 is a primary row (asked), nothing is volunteered.
    expect(FIXTURE.s23_child_off.rows.map((r) => r.disposition)).not.toContain('volunteered_with_evidence');
    expect(FIXTURE.all_off.rows.map((r) => r.disposition)).not.toContain('volunteered_with_evidence');
  });
});

describe('carriedAnswerOwners on the worker rows (pure)', () => {
  it('the skip is never an owner and q10 never credits the coverage row below it', () => {
    expect(carriedAnswerOwners(FIXTURE.s23_on.rows)).toEqual([]);                  // q8 answered: nothing to credit
    const owners = carriedAnswerOwners(withOwnerUnanswered(FIXTURE.s23_on.rows));
    expect(owners.map((r) => r.question_key)).toEqual(['q8']);                      // the named owner, index 7
  });

  it('the marker and the inherited shape inference agree (the coverage row is skipped by both)', () => {
    const variant = withOwnerUnanswered(FIXTURE.s23_on.rows);
    expect(carriedAnswerOwners(unmarked(variant)).map((r) => r.question_key)).toEqual(['q8']);
    expect(carriedAnswerOwners(productionShape(variant)).map((r) => r.question_index)).toEqual([7]);
  });
});

describe('phone first score: evidence count of the worker rows', () => {
  const answeredByDisposition = (rows: readonly ProgressRow[]) =>
    rows.filter((r) => ANSWERED_DISPOSITIONS.includes(r.disposition)).length;

  it('S23 on: the skipped q9 counts once, for q9; 10 of 10 with the API credit on and off', async () => {
    expect(answeredByDisposition(FIXTURE.s23_on.rows)).toBe(10);
    for (const env of [FLAGS_ON, CHILD_OFF, MASTER_OFF]) {
      const m = await measure(productionShape(FIXTURE.s23_on.rows), env);
      expect(m, JSON.stringify(env)).toMatchObject({ answered: 10, planned: 10 });
    }
  });

  it('the carried split credits its named owner q8 only with the API credit on', async () => {
    const rows = productionShape(withOwnerUnanswered(FIXTURE.s23_on.rows));
    const on = await measure(rows, FLAGS_ON);
    expect(on).toMatchObject({ answered: 10, planned: 10,
      select: 'disposition,question_index,source_event_id,turn_count' });
    const childOff = await measure(rows, CHILD_OFF);
    expect(childOff).toMatchObject({ answered: 9, planned: 10, select: 'disposition' });
    const masterOff = await measure(rows, MASTER_OFF);
    expect(masterOff).toMatchObject({ answered: 9, planned: 10, select: 'disposition' });
  });

  it('S23 off (child, master): the rows count exactly as the inherited reader counts them', async () => {
    for (const rows of [FIXTURE.s23_child_off.rows, FIXTURE.all_off.rows]) {
      const expected = answeredByDisposition(rows);
      for (const env of [CHILD_OFF, MASTER_OFF]) {
        const m = await measure(productionShape(rows), env);
        expect(m).toMatchObject({ answered: expected, planned: 10, select: 'disposition' });
      }
      // With the credit on, q9's carried row names q8 (answered): no extra credit.
      expect(await measure(productionShape(rows), FLAGS_ON)).toMatchObject({ answered: expected, planned: 10 });
    }
  });
});
