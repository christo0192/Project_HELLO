/**
 * Slice S7 (structured Lexy bots): what the R1 lists and the Ashby partner view show for a structured
 * result (design v3 6.6 "lib/r1/verdict.ts (M2)" and "Partner view (S-4)"; 1.3; 9.1 S7 "Lists",
 * "Partner view").
 *
 * The rows shown here are not hand-made: each is the row the structured scorer stored for a fixture
 * session, projected through the readers' OWN column list (`R1_SHOWN_VERDICT_COLUMNS`) exactly as
 * PostgREST would answer it. The role-play cases run against main today.
 */
import { describe, expect, it } from 'vitest';
import { runR1Assessment } from '../services/r1-assessment.js';
import {
  R1_SHOWN_VERDICT_COLUMNS, r1ShownVerdictOfRow, r1ShownVerdictOfSelect,
} from '../lib/r1/verdict.js';
import type { PartnerAssessmentView } from '../integrations/ashby-partner/store.js';
import { ASHBY_VIEW_WORDS, computeAshbyView, type AshbyView } from '../integrations/ashby-partner/view.js';
import {
  NOW, ROUND_ID, SESSION_ID,
  comp, createFakeModel, noSleep, projectSelect, scorecardFor, scriptWith, structuredSession,
  type Row, type SessionSpec, type StructuredWorld,
} from './support/r1-structured-scoring-world.js';

// ─────────────────────────────────────────────────────────────────────────────────────────────────
// ASSUMPTIONS (names and shapes the design does not fix; align them here in one edit)
//  A1. `runR1Assessment(sessionId, {client, infer, now, sleep})` stores the structured row; the model
//      answers `{ topics: [{topic_id, level, criteria, evidence, rationale}] }`.
//  A2. The shown verdict of the cut-short placeholder has `state: 'cut_short'` (6.6 names the state).
//  A3. A structured verdict with a null overall is sent to Ashby as view code `result` with
//      `assessment_result` of type `string` holding the verdict word (6.6: "the existing string form").
// ─────────────────────────────────────────────────────────────────────────────────────────────────

/** The select list readers used before S7 (main, 2026-12-23): S7 only appends to it. */
const COLUMNS_BEFORE_S7 =
  'id,recommendation,overall_score,'
  + 'r1_outcome:raw->r1->>outcome,r1_scored_recommendation:raw->r1->>scored_recommendation,'
  + 'r1_valid:raw->r1->valid,r1_gate_failures:raw->r1->gate->failures,'
  + 'r1_runs_agree:raw->r1->agreement->runs_agree,'
  + 'r1_qualifying_turns:raw->r1->administration_quality->counts->qualifyingTurns';

const ts = [comp('l1'), comp('l2'), comp('l3')];
function spec(over: Partial<SessionSpec> = {}): SessionSpec {
  return { script: scriptWith({ sections: [{ name: 's', topics: ts }] }), scorecard: scorecardFor(ts.map((t) => t.id)), ...over };
}

async function scored(over: Partial<SessionSpec> = {}, levels: number | null = 4): Promise<{ world: StructuredWorld; row: Row }> {
  const world = structuredSession(spec(over));
  const model = createFakeModel(world, () => (levels === null ? { level: null, evidence: [] } : { level: levels }));
  await runR1Assessment(SESSION_ID, { client: world.db.client, infer: model.infer, now: () => NOW, sleep: noSleep } as never);
  expect(world.tables.assessments).toHaveLength(1);
  return { world, row: world.tables.assessments![0]! };
}

/** What a list select answers for the stored row (the readers' own column list). */
const listRow = (row: Row): Row => {
  const projected = projectSelect(row, R1_SHOWN_VERDICT_COLUMNS);
  // Only what the select names: drop the row's other columns the double keeps for convenience.
  const names = R1_SHOWN_VERDICT_COLUMNS.split(',').map((token) => token.split(':')[0]!.trim());
  return Object.fromEntries(names.map((name) => [name, projected[name] ?? null]));
};

const borderlineNoOverall = (): Promise<{ world: StructuredWorld; row: Row }> => scored({
  plans: Object.fromEntries(ts.map((t) => [t.id, { status: 'declined' as const }])),
}, null);

const cutShort = (): Promise<{ world: StructuredWorld; row: Row }> => scored({
  plans: Object.fromEntries(ts.slice(1).map((t) => [t.id, { status: 'not_reached' as const }])),
  endReason: 'candidate_left',
});

describe('the list select and the shown verdict (M2)', () => {
  it('R1_SHOWN_VERDICT_COLUMNS keeps every column it had and adds r1_structured at raw->r1->structured->>schema', () => {
    expect(R1_SHOWN_VERDICT_COLUMNS.startsWith(COLUMNS_BEFORE_S7)).toBe(true);
    expect(R1_SHOWN_VERDICT_COLUMNS.split(',')).toContain('r1_structured:raw->r1->structured->>schema');
  });

  it('a structured Borderline with no overall shows Borderline (queue and rounds list)', async () => {
    const { row } = await borderlineNoOverall();
    expect(row.recommendation).toBe('hold');
    expect(row.overall_score).toBeNull();
    const shown = r1ShownVerdictOfSelect(listRow(row), true);
    expect(shown).toMatchObject({ state: 'verdict', recommendation: 'hold', overall: null });
    expect(r1ShownVerdictOfRow(row, true)).toMatchObject({ state: 'verdict', recommendation: 'hold', overall: null });
  });

  it('a structured verdict with an overall shows the verdict and the stored overall', async () => {
    const { row } = await scored();
    expect(r1ShownVerdictOfSelect(listRow(row), true)).toMatchObject({ state: 'verdict', recommendation: 'advance', overall: 75 });
  });

  it('a structured interview cut short shows the cut_short state, no verdict and no overall', async () => {
    const { row } = await cutShort();
    const shown = r1ShownVerdictOfSelect(listRow(row), true);
    expect(shown).toMatchObject({ state: 'cut_short', recommendation: null, overall: null });
    expect(r1ShownVerdictOfRow(row, true).state).toBe('cut_short');
  });

  it('the structured result keeps runs_agree at the existing path', async () => {
    const { row } = await scored();
    expect(listRow(row).r1_runs_agree).toBe(true);
  });
});

describe('old role-play results render exactly as before', () => {
  const MIN = 8;
  const CASES: Array<[string, Row, Row]> = [
    ['a decided Select', {
      id: 'a', recommendation: 'advance', overall_score: 67, r1_outcome: 'scored', r1_scored_recommendation: 'advance',
      r1_valid: true, r1_gate_failures: [], r1_runs_agree: true, r1_qualifying_turns: 9,
    }, { state: 'verdict', recommendation: 'advance', overall: 67, source: 'decided', has_warnings: false, qualifying_turns: 9, min_turns: MIN }],
    ['a decided Borderline with failed checks (numeric string overall)', {
      id: 'b', recommendation: 'hold', overall_score: '52.00', r1_outcome: 'scored', r1_scored_recommendation: 'hold',
      r1_valid: false, r1_gate_failures: ['runs_disagree'], r1_runs_agree: false, r1_qualifying_turns: 10,
    }, { state: 'verdict', recommendation: 'hold', overall: 52, source: 'decided', has_warnings: true, qualifying_turns: 10, min_turns: MIN }],
    ['an older row shown from the scorer by display only', {
      id: 'c', recommendation: null, overall_score: 40, r1_outcome: 'scored', r1_scored_recommendation: 'reject',
      r1_valid: false, r1_gate_failures: ['latency_p95_exceeded'], r1_runs_agree: true, r1_qualifying_turns: null,
    }, { state: 'verdict', recommendation: 'reject', overall: 40, source: 'stored', has_warnings: true, qualifying_turns: null, min_turns: MIN }],
    ['too little of the mock call', {
      id: 'd', recommendation: null, overall_score: null, r1_outcome: 'too_little_roleplay', r1_scored_recommendation: null,
      r1_valid: false, r1_gate_failures: ['too_little_roleplay', 'too_few_candidate_turns'], r1_runs_agree: null, r1_qualifying_turns: 3,
    }, { state: 'not_enough_roleplay', recommendation: null, overall: null, source: null, has_warnings: false, qualifying_turns: 3, min_turns: MIN }],
    ['a scoring_failed placeholder', {
      id: 'e', recommendation: null, overall_score: null, r1_outcome: 'scoring_failed', r1_scored_recommendation: null,
      r1_valid: false, r1_gate_failures: ['scoring_failed'], r1_runs_agree: null, r1_qualifying_turns: null,
    }, { state: 'not_scored', recommendation: null, overall: null, source: null, has_warnings: false, qualifying_turns: null, min_turns: MIN }],
    ['a scored row too short to score', {
      id: 'f', recommendation: null, overall_score: 30, r1_outcome: 'scored', r1_scored_recommendation: 'reject',
      r1_valid: false, r1_gate_failures: ['too_few_candidate_turns'], r1_runs_agree: true, r1_qualifying_turns: 5,
    }, { state: 'not_enough_roleplay', recommendation: null, overall: null, source: null, has_warnings: false, qualifying_turns: 5, min_turns: MIN }],
  ];

  it.each(CASES)('%s', (_label, select, expected) => {
    expect(r1ShownVerdictOfSelect(select, true)).toEqual(expected);
    // The new column is null for every role-play row and changes nothing.
    expect(r1ShownVerdictOfSelect({ ...select, r1_structured: null }, true)).toEqual(expected);
  });

  it('with the always-acts switch off, a role-play row reads as before', () => {
    expect(r1ShownVerdictOfSelect(CASES[2]![1], false).state).toBe('not_scored');
    expect(r1ShownVerdictOfSelect(CASES[0]![1], false)).toEqual(CASES[0]![2]);
  });
});

// ── The Ashby partner view (S-4) ───────────────────────────────────────────────────────────────

const ASSESS = '6d000000-0000-4000-8000-0000000000a1';
const CAND = '6d000000-0000-4000-8000-0000000000c1';
const ORIGIN = 'https://hiku.example.com';
const T = '2026-12-09T06:00:00.000Z';

function partnerView(verdict: Row | null, roundId = ROUND_ID): PartnerAssessmentView {
  return {
    assessment: {
      id: ASSESS, state: 'active', cancelCode: null, product: 'r1', channel: 'book', origin: 'partner', candidateId: CAND,
      inviteGeneration: 1, inviteExpiresAt: '2026-12-16T06:00:00.000Z', interviewRoundId: roundId, bookingId: null, ashbyViewCode: null,
      ashbyViewDigest: null, ashbySentAt: null, ashbyFailedAt: null, createdAt: T, updatedAt: T, inviteMailBy: 'hiku',
    },
    connection: { id: '6d000000-0000-4000-8000-000000000001', status: 'sandbox', isHome: false, ashbyKeySource: 'stored', ashbyKeyStatus: 'ok', updatesPaused: false, inviteMailBy: 'hiku' },
    mail: null,
    booking: null,
    round: { id: roundId, status: 'completed', attemptsCounted: 1, attemptsAllowed: 2, assessmentId: '6d000000-0000-4000-8000-0000000000e1', expiresAt: '2026-12-30T00:00:00.000Z' },
    verdict,
    decisionUseBlockedAt: null,
  };
}

const compute = (v: PartnerAssessmentView): AshbyView => computeAshbyView({ view: v, alwaysActs: true, webOrigin: ORIGIN });

describe('the Ashby partner view (S-4)', () => {
  it('a structured verdict with an overall is sent as numeric_score, as today', async () => {
    const { row } = await scored();
    const view = compute(partnerView(listRow(row)));
    expect(view.code).toBe('result');
    expect(view.body?.assessment_result).toEqual({ identifier: 'hiku_score', label: 'HIKU score', type: 'numeric_score', value: 75 });
    expect(view.complete).toBe(true);
  });

  it('a structured Borderline with a null overall is sent with the verdict word in the string form', async () => {
    const { row } = await borderlineNoOverall();
    const view = compute(partnerView(listRow(row)));
    expect(view.code).toBe('result');
    expect(view.body?.assessment_status?.value).toBe(ASHBY_VIEW_WORDS.completed);
    expect(view.body?.assessment_result).toMatchObject({ type: 'string', value: 'Borderline' });
    expect(view.body?.assessment_profile_url?.value).toBe(`${ORIGIN}/interviews/${ROUND_ID}`);
    expect(view.complete).toBe(true);
  });

  it('a structured interview cut short is sent as not scored, never as a mock-call shortfall', async () => {
    const { row } = await cutShort();
    const view = compute(partnerView(listRow(row)));
    expect(view.code).toBe('not_scored');
    expect(view.body?.assessment_result?.type).toBe('string');
    expect(String(view.body?.assessment_result?.value)).toMatch(/^Not scored/);
    expect(String(view.body?.assessment_result?.value)).not.toMatch(/mock call|role-play/i);
  });

  it('role-play partner results are unchanged: score, Borderline with checks, and the mock-call shortfall', () => {
    const decided = compute(partnerView({
      id: 'x', recommendation: 'hold', overall_score: 58, r1_outcome: 'scored', r1_scored_recommendation: 'hold',
      r1_valid: false, r1_gate_failures: ['runs_disagree'], r1_runs_agree: false, r1_qualifying_turns: 9,
    }));
    expect(decided).toEqual({
      code: 'result',
      complete: true,
      body: {
        assessment_id: ASSESS,
        assessment_status: { identifier: 'status', label: 'Status', type: 'string', value: 'Completed' },
        assessment_result: { identifier: 'hiku_score', label: 'HIKU score', type: 'numeric_score', value: 58 },
        assessment_profile_url: { identifier: 'hiku_report', label: 'Open in HIKU', type: 'url', value: `${ORIGIN}/interviews/${ROUND_ID}` },
        metadata: [
          { identifier: 'hiku_recommendation', label: 'HIKU recommendation', type: 'string', value: 'Borderline' },
          { identifier: 'hiku_checks', label: 'Checks', type: 'string', value: 'Checks to review' },
        ],
      },
    });
    const short = compute(partnerView({
      id: 'y', recommendation: null, overall_score: null, r1_outcome: 'too_little_roleplay', r1_scored_recommendation: null,
      r1_valid: false, r1_gate_failures: ['too_little_roleplay'], r1_runs_agree: null, r1_qualifying_turns: 2,
    }));
    expect(short).toEqual({
      code: 'not_scored',
      complete: true,
      body: {
        assessment_id: ASSESS,
        assessment_status: { identifier: 'status', label: 'Status', type: 'string', value: 'Completed' },
        assessment_result: { identifier: 'hiku_score', label: 'HIKU score', type: 'string', value: 'Not scored: too little of the mock call' },
        assessment_profile_url: { identifier: 'hiku_report', label: 'Open in HIKU', type: 'url', value: `${ORIGIN}/interviews/${ROUND_ID}` },
      },
    });
    const failed = compute(partnerView({
      id: 'z', recommendation: null, overall_score: null, r1_outcome: 'scoring_failed', r1_scored_recommendation: null,
      r1_valid: false, r1_gate_failures: ['scoring_failed'], r1_runs_agree: null, r1_qualifying_turns: null,
    }));
    expect(failed.code).toBe('not_scored');
    expect(failed.body?.assessment_result?.value).toBe('Not scored');
  });
});
