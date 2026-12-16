/**
 * Request 2A — the Ashby scorecard of a THIN call (interview evidence graded
 * `insufficient`), marked as thin, behind ASHBY_THIN_SCORECARDS_ENABLED.
 *
 *   1. the thin line: its texts, built only from the stored counts, ASCII,
 *      no digit but the two counts, never the word "evidence";
 *   2. the switch: only the literal `true` is on;
 *   3. the v2 adapter: the line comes first and survives the 2000 bound on
 *      whole lines; no line keeps today's bytes exactly;
 *   4. M1 through the REAL stores (an in-memory Supabase): the enqueue marker
 *      equals the execute marker on the same thin row, and the Summary field
 *      submitted to Ashby opens with the thin line;
 *   5. the seam's backfill options (dry run, paused mappings) and refusals;
 *   6. the worker, the saga and the observer with the switch on and off, and
 *      the guard that refuses a thin card built without its line.
 *
 * Zero network. Made-up rows only.
 */

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  hasThinCallLine,
  thinCallLine,
  thinScorecardsEnabled,
  THIN_CALL_PREFIX,
  THIN_MARK_MISSING,
} from '../integrations/ashby/thin-scorecard.js';
import {
  buildV2RichSummary,
  isV2AdapterBlocked,
  MAX_SUMMARY_TOTAL_LEN,
  scorecardSourceFromV2Assessment,
  type PersistedV2AssessmentRow,
} from '../integrations/ashby/scorecard-v2-adapter.js';
import {
  ashbyReviewPath,
  bindFeedbackForm,
  buildScorecard,
  HELLO_CHRISTY_SCORECARD_BINDING,
  type ScorecardSource,
} from '../integrations/ashby/scorecard.js';
import { createWorkflowStores } from '../integrations/ashby/workflow-stores.js';
import { ASSESSMENT_EVIDENCE_SELECT, readAssessmentEvidence } from '../integrations/ashby/assessment-evidence.js';
import {
  enqueueScorecard,
  type OperationClaimRow,
  type RuntimeWorkflowStores,
  type SagaDeps,
} from '../integrations/ashby/orchestration.js';
import { runClaimedAshbyOperation } from '../integrations/ashby/operation-worker.js';
import { observeAshbyCompletion, EVIDENCE_INSUFFICIENT_REVIEW_REASON } from '../integrations/ashby/completion-observer.js';
import type { ProbeFeedbackForm, ProbeFormField } from '../integrations/ashby/probe.js';

const SWITCH = 'ASHBY_THIN_SCORECARDS_ENABLED';
const LINK_ID = '7a1a0000-0000-4000-8000-000000000001';
const SESSION_ID = '7a1a0000-0000-4000-8000-000000000002';
const FORM_ID = HELLO_CHRISTY_SCORECARD_BINDING.formDefinitionId!;
const PATHS = HELLO_CHRISTY_SCORECARD_BINDING.fieldPaths!;
const ORIGIN = 'https://hello.example.com';

afterEach(() => vi.unstubAllEnvs());

function evidence(over: Partial<{ grade: unknown; reason: unknown; answered: unknown; planned: unknown }> = {}) {
  return { grade: 'insufficient', reason: 'partial_thin', answered: 2, planned: 10, ...over };
}

// ═══════════════════════════════════════════════════════════════════════
describe('thinCallLine — built only from the stored counts', () => {
  it('says how many of the planned questions were answered', () => {
    expect(thinCallLine(evidence())).toBe(
      'Thin call: answered 2 of 10 planned questions. Treat the rating as a lean, not a decision.',
    );
    expect(thinCallLine(evidence({ answered: 0, planned: 5, reason: 'no_candidate_speech' }))).toBe(
      'Thin call: answered 0 of 5 planned questions. Treat the rating as a lean, not a decision.',
    );
  });

  it('names a call our side cut off', () => {
    expect(thinCallLine(evidence({ reason: 'infra_interrupted', answered: 1, planned: 5 }))).toBe(
      'Thin call (cut off on our side): answered 1 of 5 planned questions. Treat the rating as a lean, not a decision.',
    );
    expect(thinCallLine(evidence({ reason: 'infra_interrupted', answered: null, planned: null }))).toBe(
      'Thin call (cut off on our side): too little of the planned interview took place to decide. Treat the rating as a lean, not a decision.',
    );
  });

  it('never claims "too little" when the share could not be measured', () => {
    expect(thinCallLine(evidence({ reason: 'evidence_read_failed', answered: null, planned: null }))).toBe(
      'Thin call: the share of planned questions answered could not be measured. Treat the rating as a lean, not a decision.',
    );
  });

  it.each([
    ['no plan', { reason: 'no_plan', answered: null, planned: null }],
    ['a NULL answered', { answered: null }],
    ['a NULL planned', { planned: null }],
    ['planned 0', { answered: 0, planned: 0 }],
    ['answered above planned', { answered: 6, planned: 5 }],
    ['a negative count', { answered: -1 }],
    ['a fraction', { answered: 1.5 }],
    ['a string count', { answered: '2' }],
  ])('%s reads as unknown counts', (_label, over) => {
    expect(thinCallLine(evidence(over))).toBe(
      'Thin call: too little of the planned interview took place to decide. Treat the rating as a lean, not a decision.',
    );
  });

  it.each([
    ['decision', evidence({ grade: 'decision' })],
    ['NULL', evidence({ grade: null })],
    ['an unknown grade', evidence({ grade: 'thin' })],
    ['no row', null],
    ['undefined', undefined],
  ])('is null for %s', (_label, row) => {
    expect(thinCallLine(row as never)).toBeNull();
  });

  it('is ASCII, starts with the prefix, never says "evidence", and holds no digit but the two counts', () => {
    const lines = [
      thinCallLine(evidence({ answered: 3, planned: 8 })),
      thinCallLine(evidence({ reason: 'infra_interrupted', answered: 3, planned: 8 })),
      thinCallLine(evidence({ reason: 'evidence_read_failed' })),
      thinCallLine(evidence({ reason: 'no_plan', answered: null, planned: null })),
    ];
    for (const line of lines) {
      expect(line).not.toBeNull();
      expect(line!).toMatch(/^[\x20-\x7e]+$/);
      expect(line!.startsWith(THIN_CALL_PREFIX)).toBe(true);
      expect(line!).not.toMatch(/evidence/i);
      expect(line!).not.toMatch(/\n/);
    }
    expect(lines[0]!.match(/\d+/g)).toEqual(['3', '8']);
    expect(lines[1]!.match(/\d+/g)).toEqual(['3', '8']);
    expect(lines[2]!.match(/\d/g)).toBeNull();
    expect(lines[3]!.match(/\d/g)).toBeNull();
  });

  it('hasThinCallLine reads only the start of a Summary', () => {
    expect(hasThinCallLine(`${thinCallLine(evidence())}\nAI phone screen`)).toBe(true);
    expect(hasThinCallLine('AI phone screen — weighted 2/4 across 1 metric.\nThin call: ...')).toBe(false);
    expect(hasThinCallLine('')).toBe(false);
    expect(hasThinCallLine(null)).toBe(false);
  });
});

describe('the switch', () => {
  it.each([
    [undefined, false], ['', false], ['false', false], ['TRUE', false], ['1', false], ['yes', false], [' true', false], ['true', true],
  ])('%s is %s', (value, on) => {
    if (value === undefined) vi.stubEnv(SWITCH, undefined as unknown as string);
    else vi.stubEnv(SWITCH, value);
    expect(thinScorecardsEnabled()).toBe(on);
  });
});

// ═══════════════════════════════════════════════════════════════════════
function metricResult(key: string, name: string, score: number | null, rationale = `why ${key}`) {
  return {
    configMetricId: `cfg-${key}`, score,
    evidenceStatus: score === null ? 'insufficient_evidence' : 'scored',
    rationale, evidenceRefs: ['turn-1'],
    metric: { id: `cfg-${key}`, libraryMetricId: `lib-${key}`, key, name, instruction: 'i', rubric: {}, weightBps: 2000, displayOrder: 0 },
  };
}

/** A thin v2 row, the production shape of the backlog: one metric scored, a verdict, 2 of 10 answered. */
function thinRow(over: Partial<PersistedV2AssessmentRow> & Record<string, unknown> = {}): Record<string, unknown> {
  return {
    id: 'assess-thin-1',
    schema_version: 2,
    scoring_status: 'incomplete_evidence',
    score_scale_max: 4,
    weighted_score_5: 2,
    recommendation: 'reject',
    metric_results: [
      metricResult('communication', 'Communication', 2),
      metricResult('profile_relevance', 'Profile relevance', null),
      metricResult('night_shift_fit', 'Night-shift fit', null),
    ],
    role_fit: { score: 4, red_flags: [] },
    provenance: { requestedModel: 'synthetic-model', prompt_template_version: 'scoring-v2' },
    created_at: '2026-10-20T00:00:00Z',
    ...over,
  };
}

function longRow(): Record<string, unknown> {
  const long = (k: string) => `${k} `.repeat(200).slice(0, 280);
  return thinRow({
    metric_results: [
      metricResult('communication', 'Communication', 2, long('a')),
      metricResult('profile_relevance', 'Profile relevance', 3, long('b')),
      metricResult('night_shift_fit', 'Night-shift fit', 1, long('c')),
      metricResult('compensation_fit', 'Compensation fit', null, long('d')),
      metricResult('stability', 'Stability', 2, long('e')),
      metricResult('motivation', 'Motivation', 3, long('f')),
      metricResult('ownership', 'Ownership', 2, long('g')),
    ],
  });
}

describe('v2 adapter — the lead line', () => {
  const LEAD = thinCallLine(evidence())!;

  it('comes first, before the header, and the rest is the same text as without it', () => {
    const base = scorecardSourceFromV2Assessment(thinRow(), { reviewPath: ashbyReviewPath(LINK_ID) });
    const led = scorecardSourceFromV2Assessment(thinRow(), { reviewPath: ashbyReviewPath(LINK_ID), leadLine: LEAD });
    if (isV2AdapterBlocked(base) || isV2AdapterBlocked(led)) throw new Error('unexpected block');
    expect(led.summary.split('\n')[0]).toBe(LEAD);
    expect(led.summary).toBe(`${LEAD}\n${base.summary}`);
    expect(led.summary.split('\n')[1]).toMatch(/^AI phone screen/);
  });

  it('no lead (absent, null or empty) keeps the Summary byte for byte', () => {
    const plain = scorecardSourceFromV2Assessment(thinRow(), { reviewPath: ashbyReviewPath(LINK_ID) });
    for (const leadLine of [undefined, null, '']) {
      const same = scorecardSourceFromV2Assessment(thinRow(), { reviewPath: ashbyReviewPath(LINK_ID), leadLine });
      expect(same).toEqual(plain);
    }
    expect(buildV2RichSummary(2, ['x — 2/4'], MAX_SUMMARY_TOTAL_LEN, 4, { scored: 1, notScored: 0 }, null))
      .toBe(buildV2RichSummary(2, ['x — 2/4'], MAX_SUMMARY_TOTAL_LEN, 4, { scored: 1, notScored: 0 }));
  });

  it('a card near 2000 characters keeps the lead and drops whole metric lines, never a cut one', () => {
    const plain = scorecardSourceFromV2Assessment(longRow(), { reviewPath: ashbyReviewPath(LINK_ID) });
    const led = scorecardSourceFromV2Assessment(longRow(), { reviewPath: ashbyReviewPath(LINK_ID), leadLine: LEAD });
    if (isV2AdapterBlocked(plain) || isV2AdapterBlocked(led)) throw new Error('unexpected block');
    expect(plain.summary.length).toBeGreaterThan(MAX_SUMMARY_TOTAL_LEN - LEAD.length);
    expect(led.summary.length).toBeLessThanOrEqual(MAX_SUMMARY_TOTAL_LEN);
    const ledLines = led.summary.split('\n');
    expect(ledLines[0]).toBe(LEAD);
    // Every remaining line is a whole line of the card without the lead.
    const plainLines = plain.summary.split('\n');
    expect(ledLines.slice(1)).toEqual(plainLines.slice(0, ledLines.length - 1));
    expect(ledLines.length - 1).toBeLessThan(plainLines.length);
    // buildScorecard does not cut it again: the Summary sent is the adapter's.
    const built = buildScorecard(led as ScorecardSource, { min: 1, max: 4 });
    expect(built.ok && built.scorecard.summary).toBe(led.summary);
  });
});

// ═══════════════════════════════════════════════════════════════════════
interface MemState {
  assessment: Record<string, unknown> | null;
  evidence: { data: unknown; error: unknown };
  mapping: Record<string, unknown> | null;
  existingOp: boolean;
  engagement: Record<string, unknown> | null;
}

/**
 * An in-memory Supabase that answers by table and by the columns asked for:
 * the scorecard read vs the evidence read on `assessments`, the admission
 * read on `ashby_operations`, the two link reads. Records every RPC.
 */
function memClient(over: Partial<MemState> = {}) {
  const state: MemState = {
    assessment: thinRow(),
    evidence: { data: { evidence_grade: 'insufficient', evidence_reason: 'partial_thin', evidence_answered: 2, evidence_planned: 10 }, error: null },
    mapping: { status: 'enabled', feedback_form_id: FORM_ID, archived_at: null, mapping_kind: 'screening' },
    existingOp: false,
    engagement: { application_link_id: LINK_ID, cycle_number: 1 },
    ...over,
  };
  const rpc = vi.fn(async (_name: string, _args: Record<string, unknown>) => ({ data: { status: 'inserted', id: 'op-1' }, error: null }));
  const selects: Array<{ table: string; columns: string }> = [];
  const client = {
    from(table: string) {
      let columns = '';
      const builder: Record<string, unknown> = {};
      builder.select = (c: string) => { columns = c; selects.push({ table, columns: c }); return builder; };
      for (const m of ['eq', 'order', 'limit', 'in', 'is']) builder[m] = () => builder;
      builder.maybeSingle = async () => {
        if (table === 'assessments') {
          if (columns === ASSESSMENT_EVIDENCE_SELECT) return state.evidence;
          return { data: state.assessment, error: null };
        }
        if (table === 'ashby_operations') return { data: state.existingOp ? { id: 'op-old' } : null, error: null };
        if (table === 'phone_engagements') return { data: state.engagement, error: null };
        if (table === 'ashby_application_links') {
          return {
            data: { external_application_id: 'app_ext_1', external_job_id: 'job_1', job_mapping_id: 'map_1', session_id: null, ashby_job_mappings: state.mapping },
            error: null,
          };
        }
        return { data: null, error: null };
      };
      return builder;
    },
    rpc,
  };
  return { client, rpc, selects, state };
}

const FOUR_POINT = [1, 2, 3, 4].map((n) => ({ value: String(n), label: `${n}` }));
function field(over: Partial<ProbeFormField> & { id: string }): ProbeFormField {
  return { title: null, path: `path-${over.id}`, type: 'Score', required: false, options: [], optionsTruncated: false, ...over };
}
const LIVE_FORM: ProbeFeedbackForm = {
  formDefinitionId: FORM_ID,
  title: 'Hello Christy AI screen',
  interviewId: null, interviewTitle: null, stageId: null, stageTitle: null,
  sections: [{
    id: 'sec-1', title: 'Scores', fields: [
      field({ id: 'fx-ov', title: 'Overall recommendation', path: PATHS.overall, type: 'ValueSelect', options: FOUR_POINT }),
      field({ id: 'fx-su', title: 'Summary', path: PATHS.summary, type: 'RichText' }),
      field({ id: 'fx-rf', title: 'Red flags', path: PATHS.redFlags!, type: 'String' }),
      field({ id: 'fx-dr', title: 'Detailed report', path: PATHS.detailedReport!, type: 'Url' }),
      field({ id: 'f-co', title: 'Communication', path: 'p-co', options: FOUR_POINT }),
      field({ id: 'f-pr', title: 'Profile relevance', path: 'p-pr', options: FOUR_POINT }),
      field({ id: 'f-ns', title: 'Night-shift fit', path: 'p-ns', options: FOUR_POINT }),
      field({ id: 'f-rf', title: 'Role fit', path: 'p-rf', options: FOUR_POINT }),
    ],
  }],
  fieldCount: 8,
  schemaAvailable: true,
};

describe('M1 through the real stores: one thin row, one marker, the line in the Summary field', () => {
  beforeEach(() => vi.stubEnv(SWITCH, 'true'));

  it.each([
    ['2 of 10 answered, a Reject', thinRow(), { evidence_grade: 'insufficient', evidence_reason: 'partial_thin', evidence_answered: 2, evidence_planned: 10 }, 'Thin call: answered 2 of 10 planned questions.', '1'],
    ['0 of 10 answered, a Select', thinRow({ recommendation: 'advance', weighted_score_5: 3.5 }), { evidence_grade: 'insufficient', evidence_reason: 'no_candidate_speech', evidence_answered: 0, evidence_planned: 10 }, 'Thin call: answered 0 of 10 planned questions.', '4'],
    ['cut off on our side, a Borderline', thinRow({ recommendation: 'hold', weighted_score_5: 2.5 }), { evidence_grade: 'insufficient', evidence_reason: 'infra_interrupted', evidence_answered: 1, evidence_planned: 5 }, 'Thin call (cut off on our side): answered 1 of 5 planned questions.', '3'],
  ])('%s', async (_label, assessment, ev, opening, overall) => {
    const mem = memClient({ assessment, evidence: { data: ev, error: null } });
    const stores = createWorkflowStores(mem.client as never);

    expect(await stores.enqueueScorecardWrite!(LINK_ID, SESSION_ID)).toEqual({ status: 'inserted' });
    expect(mem.rpc).toHaveBeenCalledTimes(1);
    const [rpcName, args] = mem.rpc.mock.calls[0];
    expect(rpcName).toBe('enqueue_ashby_cycle_scorecard');
    const enqueueMarker = args.p_marker;

    const source = await stores.readScorecardSource!(LINK_ID, SESSION_ID);
    expect(source?.evidenceGrade).toBe('insufficient');
    const built = buildScorecard(source!, { min: 1, max: 4 });
    expect(built.ok).toBe(true);
    if (!built.ok) return;
    expect(built.marker).toBe(enqueueMarker);
    expect(built.scorecard.summary.split('\n')[0].startsWith(opening)).toBe(true);
    expect(built.scorecard.summary.split('\n')[0]).toBe(thinCallLine({
      grade: ev.evidence_grade, reason: ev.evidence_reason, answered: ev.evidence_answered, planned: ev.evidence_planned,
    }));

    const bound = bindFeedbackForm(built.scorecard, HELLO_CHRISTY_SCORECARD_BINDING, ORIGIN);
    expect(bound.ok).toBe(true);
    if (!bound.ok) return;
    const subs = (bound.feedbackForm as { fieldSubmissions: Array<{ path: string; value: unknown }> }).fieldSubmissions;
    const summary = subs.find((s) => s.path === PATHS.summary)!.value as { type: string; value: string };
    expect(summary.type).toBe('PlainText');
    expect(summary.value.split('\n')[0].startsWith(opening)).toBe(true);
    // The Overall value follows the verdict, as on every card (M029).
    expect(subs.find((s) => s.path === PATHS.overall)!.value).toBe(overall);
  });

  it('the evidence is read with the four columns, before the source is built', async () => {
    const mem = memClient();
    await createWorkflowStores(mem.client as never).readScorecardSource!(LINK_ID, SESSION_ID);
    const assessmentReads = mem.selects.filter((s) => s.table === 'assessments').map((s) => s.columns);
    expect(assessmentReads).toHaveLength(2);
    expect(assessmentReads[1]).toBe('evidence_grade, evidence_reason, evidence_answered, evidence_planned');
  });

  it('a decision row builds the same card, switch on or off, and never carries the line', async () => {
    const ev = { data: { evidence_grade: 'decision', evidence_reason: 'complete_call', evidence_answered: 5, evidence_planned: 5 }, error: null };
    const markers: unknown[] = [];
    for (const value of ['true', 'false']) {
      vi.stubEnv(SWITCH, value);
      const mem = memClient({ assessment: thinRow({ scoring_status: 'complete' }), evidence: ev });
      expect(await createWorkflowStores(mem.client as never).enqueueScorecardWrite!(LINK_ID, SESSION_ID)).toEqual({ status: 'inserted' });
      markers.push(mem.rpc.mock.calls[0][1].p_marker);
      const src = await createWorkflowStores(mem.client as never).readScorecardSource!(LINK_ID, SESSION_ID);
      expect(src?.summary.startsWith('AI phone screen')).toBe(true);
    }
    expect(markers[0]).toBe(markers[1]);
  });

  it('a stale schema (no evidence columns) reads as decision, with no line', async () => {
    const mem = memClient({ evidence: { data: null, error: { code: '42703', message: 'column does not exist' } } });
    const src = await createWorkflowStores(mem.client as never).readScorecardSource!(LINK_ID, SESSION_ID);
    expect(src?.evidenceGrade).toBeNull();
    expect(hasThinCallLine(src?.summary)).toBe(false);
    expect(await readAssessmentEvidence(mem.client as never, 'a')).toEqual({ grade: null, reason: null, answered: null, planned: null });
  });

  it('with re-screen cards on, a cycle-1 thin row takes the link key, as every card does', async () => {
    vi.stubEnv('ASHBY_RESCREEN_SCORECARD_ENABLED', 'true');
    const mem = memClient();
    expect(await createWorkflowStores(mem.client as never).enqueueScorecardWrite!(LINK_ID, SESSION_ID)).toEqual({ status: 'inserted' });
    expect(mem.rpc.mock.calls[0][1].p_operation_key).toBe(`ashby:scorecard:link:${LINK_ID}`);
  });
});

describe('the seam with the switch OFF: exactly as before', () => {
  beforeEach(() => vi.stubEnv(SWITCH, 'false'));

  it('a thin row is refused before the RPC (evidence_insufficient)', async () => {
    const mem = memClient();
    expect(await createWorkflowStores(mem.client as never).enqueueScorecardWrite!(LINK_ID, SESSION_ID))
      .toEqual({ status: 'evidence_insufficient' });
    expect(mem.rpc).not.toHaveBeenCalled();
  });

  it('even a dry run of the backfill is refused the same way', async () => {
    const mem = memClient();
    expect(await createWorkflowStores(mem.client as never).enqueueScorecardWrite!(LINK_ID, SESSION_ID, { dryRun: true }))
      .toEqual({ status: 'evidence_insufficient' });
  });
});

// ═══════════════════════════════════════════════════════════════════════
describe('the seam: the backfill options and the refusals (switch on)', () => {
  beforeEach(() => vi.stubEnv(SWITCH, 'true'));

  it('dryRun runs every check and makes no RPC', async () => {
    const mem = memClient();
    expect(await createWorkflowStores(mem.client as never).enqueueScorecardWrite!(LINK_ID, SESSION_ID, { dryRun: true }))
      .toEqual({ status: 'would_enqueue' });
    expect(mem.rpc).not.toHaveBeenCalled();
  });

  it('dryRun answers session_mismatch, as the RPC would, when the session is not a phone engagement of the link', async () => {
    const mem = memClient({ engagement: null });
    expect(await createWorkflowStores(mem.client as never).enqueueScorecardWrite!(LINK_ID, SESSION_ID, { dryRun: true }))
      .toEqual({ status: 'session_mismatch' });
    expect(mem.rpc).not.toHaveBeenCalled();
    const read = mem.selects.filter((s) => s.table === 'phone_engagements');
    expect(read.at(-1)?.columns).toBe('id');
  });

  it('dryRun fails closed (throws) when the engagement read errors', async () => {
    const mem = memClient();
    const from = mem.client.from.bind(mem.client);
    mem.client.from = (table: string) => {
      const b = from(table) as Record<string, unknown>;
      if (table === 'phone_engagements') b.maybeSingle = async () => ({ data: null, error: { code: '57014', message: 'timeout' } });
      return b as never;
    };
    await expect(createWorkflowStores(mem.client as never).enqueueScorecardWrite!(LINK_ID, SESSION_ID, { dryRun: true }))
      .rejects.toThrow('ashby_scorecard_enqueue_error');
    expect(mem.rpc).not.toHaveBeenCalled();
  });

  it('a paused mapping is refused unless allowPausedMapping, and then only unarchived and screening', async () => {
    const paused = { status: 'paused', feedback_form_id: FORM_ID, archived_at: null, mapping_kind: 'screening' };
    const run = async (mapping: Record<string, unknown> | null, allowPausedMapping?: boolean) => {
      const mem = memClient({ mapping });
      const out = await createWorkflowStores(mem.client as never).enqueueScorecardWrite!(LINK_ID, SESSION_ID, { dryRun: true, allowPausedMapping });
      return out.status;
    };
    expect(await run(paused)).toBe('mapping_inactive');
    expect(await run(paused, false)).toBe('mapping_inactive');
    expect(await run(paused, true)).toBe('would_enqueue');
    // M5: an archived mapping is always paused (0109), and stays refused.
    expect(await run({ ...paused, archived_at: '2026-11-01T00:00:00Z' }, true)).toBe('mapping_inactive');
    expect(await run({ ...paused, mapping_kind: 'r1_interview' }, true)).toBe('mapping_inactive');
    expect(await run({ ...paused, mapping_kind: undefined }, true)).toBe('mapping_inactive');
    expect(await run({ ...paused, status: 'drift' }, true)).toBe('mapping_inactive');
    expect(await run({ ...paused, feedback_form_id: 'another-form' }, true)).toBe('mapping_inactive');
    expect(await run({ ...paused, status: 'enabled', feedback_form_id: 'another-form' }, true)).toBe('mapping_inactive');
    expect(await run(null, true)).toBe('mapping_inactive');
    // The live path (no options) is what it always was: enabled + the verified form.
    expect(await run({ status: 'enabled', feedback_form_id: FORM_ID })).toBe('would_enqueue');
  });

  it('a paused mapping enqueues for real only with the option', async () => {
    const mem = memClient({ mapping: { status: 'paused', feedback_form_id: FORM_ID, archived_at: null, mapping_kind: 'screening' } });
    const stores = createWorkflowStores(mem.client as never);
    expect(await stores.enqueueScorecardWrite!(LINK_ID, SESSION_ID)).toEqual({ status: 'mapping_inactive' });
    expect(await stores.enqueueScorecardWrite!(LINK_ID, SESSION_ID, { allowPausedMapping: true })).toEqual({ status: 'inserted' });
    expect(mem.rpc).toHaveBeenCalledTimes(1);
  });

  it('a link that already has a card is duplicate, with no RPC, dry run or not', async () => {
    for (const opts of [undefined, { dryRun: true }, { allowPausedMapping: true }]) {
      const mem = memClient({ existingOp: true });
      expect(await createWorkflowStores(mem.client as never).enqueueScorecardWrite!(LINK_ID, SESSION_ID, opts))
        .toEqual({ status: 'duplicate' });
      expect(mem.rpc).not.toHaveBeenCalled();
    }
  });

  it('a thin row with no verdict gets no card (assessment_incomplete): no Overall value can exist', async () => {
    for (const assessment of [
      thinRow({ recommendation: null, weighted_score_5: null }),
      thinRow({ recommendation: 'human_review', weighted_score_5: null }),
      thinRow({ recommendation: null }),
    ]) {
      const mem = memClient({ assessment });
      expect(await createWorkflowStores(mem.client as never).enqueueScorecardWrite!(LINK_ID, SESSION_ID, { dryRun: true }))
        .toEqual({ status: 'assessment_incomplete' });
    }
  });

  it('a missing assessment or link answers as before', async () => {
    const none = memClient({ assessment: null });
    expect(await createWorkflowStores(none.client as never).enqueueScorecardWrite!(LINK_ID, SESSION_ID, { dryRun: true }))
      .toEqual({ status: 'assessment_missing' });
  });

  it('an evidence read error fails closed (throws), with no RPC', async () => {
    const mem = memClient({ evidence: { data: null, error: { code: '57014', message: 'timeout' } } });
    await expect(createWorkflowStores(mem.client as never).enqueueScorecardWrite!(LINK_ID, SESSION_ID))
      .rejects.toThrow('ashby_scorecard_enqueue_error');
    expect(mem.rpc).not.toHaveBeenCalled();
    expect(await createWorkflowStores(mem.client as never).readScorecardSource!(LINK_ID, SESSION_ID)).toBeNull();
  });
});

describe('the seam refuses a thin card built without its line (M1 guard)', () => {
  beforeEach(() => vi.stubEnv(SWITCH, 'true'));
  afterEach(() => { vi.doUnmock('../integrations/ashby/thin-scorecard.js'); vi.resetModules(); });

  it('answers thin_mark_missing and makes no RPC when the line builder fails', async () => {
    vi.resetModules();
    vi.doMock('../integrations/ashby/thin-scorecard.js', async (importOriginal) => ({
      ...(await importOriginal<typeof import('../integrations/ashby/thin-scorecard.js')>()),
      thinCallLine: () => null,
    }));
    const { createWorkflowStores: freshStores } = await import('../integrations/ashby/workflow-stores.js');
    const mem = memClient();
    expect(await freshStores(mem.client as never).enqueueScorecardWrite!(LINK_ID, SESSION_ID)).toEqual({ status: THIN_MARK_MISSING });
    expect(mem.rpc).not.toHaveBeenCalled();
  });
});

// ═══════════════════════════════════════════════════════════════════════
function claimRow(): OperationClaimRow {
  return {
    id: 'op_thin', operationType: 'scorecard_write', operationKey: `ashby:scorecard:link:${LINK_ID}`,
    applicationLinkId: LINK_ID, leaseToken: 'lease_thin', attempts: 1, maxAttempts: 5, marker: 'm',
    sourceSessionId: SESSION_ID,
  };
}

function workerStores(readScorecardSource: RuntimeWorkflowStores['readScorecardSource']) {
  const failures: Array<[string, boolean]> = [];
  const completes: string[] = [];
  const stores = {
    claimOperation: async () => claimRow(),
    readLink: async () => ({
      id: LINK_ID, externalApplicationId: 'app_ext_1', externalJobId: null, externalResumeFileHandle: null,
      jobMappingId: null, candidateId: null, sessionId: SESSION_ID, inviteId: null, lifecycle: 'writeback_pending', terminalState: null,
    }),
    readScorecardSource,
    failOperation: async (_id: string, _t: string, reason: string, retryable: boolean) => { failures.push([reason, retryable]); return { outcome: 'failed' as const }; },
    deferOperation: async () => 'ok' as const,
    completeOperation: async (_id: string, _t: string, anchor: string) => { completes.push(anchor); return 'ok' as const; },
  } as unknown as RuntimeWorkflowStores;
  return { stores, failures, completes };
}

async function runWorker(stores: RuntimeWorkflowStores, submit = vi.fn(async (_req: unknown) => ({}))) {
  const events: string[] = [];
  const out = await runClaimedAshbyOperation({
    stores,
    materialization: {} as never,
    scorecard: { submit, dashboardOrigin: ORIGIN, readFormDefinition: async () => LIVE_FORM },
    resolveMappingForLink: async () => null,
    reissuePathFor: () => '/x',
    email: { providerApproved: false, domainVerified: false },
    owner: 'w1',
    leaseSeconds: 30,
    onEvent: (e) => events.push(`${e.kind}:${e.code ?? ''}`),
  });
  return { out, submit, events };
}

function sagaSource(over: Partial<ScorecardSource> = {}): ScorecardSource {
  return {
    externalApplicationId: 'app_ext_1',
    overallScore: 40,
    recommendation: 'reject',
    dimensions: [{ key: 'communication', score: 5 }],
    summary: 'Synthetic summary.',
    provenance: { model: 'synthetic-model', scoredAt: '2026-10-20T00:00:00.000Z', version: '1' },
    reviewPath: ashbyReviewPath(LINK_ID),
    ...over,
  };
}

describe('the worker', () => {
  it('switch on: a thin source from the real store is submitted, the Summary field opening with the thin line', async () => {
    vi.stubEnv(SWITCH, 'true');
    const mem = memClient();
    const real = createWorkflowStores(mem.client as never);
    const { stores, failures, completes } = workerStores((l, s) => real.readScorecardSource!(l, s));
    const { out, submit, events } = await runWorker(stores);
    expect(failures).toEqual([]);
    expect(out).toMatchObject({ claimed: true, committed: true, code: 'scorecard_submitted' });
    expect(submit).toHaveBeenCalledTimes(1);
    const req = submit.mock.calls[0][0] as { feedbackForm: { fieldSubmissions: Array<{ path: string; value: unknown }> } };
    const summary = req.feedbackForm.fieldSubmissions.find((f) => f.path === PATHS.summary)!.value as { value: string };
    expect(summary.value.split('\n')[0]).toBe(
      'Thin call: answered 2 of 10 planned questions. Treat the rating as a lean, not a decision.',
    );
    expect(req.feedbackForm.fieldSubmissions.find((f) => f.path === PATHS.overall)!.value).toBe('1');
    expect(completes).toEqual(['scorecard_submitted']);
    expect(events).toContain('scorecard_autobind:matched_2_unmatched_0');
  });

  it('switch off: a thin source fails evidence_insufficient, non-retryable, and nothing is submitted', async () => {
    vi.stubEnv(SWITCH, 'false');
    const mem = memClient();
    const real = createWorkflowStores(mem.client as never);
    const { stores, failures } = workerStores((l, s) => real.readScorecardSource!(l, s));
    const { out, submit } = await runWorker(stores);
    expect(failures).toEqual([['evidence_insufficient', false]]);
    expect(submit).not.toHaveBeenCalled();
    expect(out).toMatchObject({ claimed: true, committed: false, code: 'evidence_insufficient' });
  });

  it('switch on: a thin source WITHOUT its line fails thin_mark_missing, non-retryable, and nothing is submitted', async () => {
    vi.stubEnv(SWITCH, 'true');
    const { stores, failures } = workerStores(async () => sagaSource({ evidenceGrade: 'insufficient' }));
    const { out, submit, events } = await runWorker(stores);
    expect(failures).toEqual([[THIN_MARK_MISSING, false]]);
    expect(submit).not.toHaveBeenCalled();
    expect(out).toMatchObject({ claimed: true, committed: false, code: THIN_MARK_MISSING });
    expect(events).toContain(`blocked:${THIN_MARK_MISSING}`);
  });

  it('a decision source is unaffected by the switch', async () => {
    for (const value of ['true', 'false']) {
      vi.stubEnv(SWITCH, value);
      const { stores, failures } = workerStores(async () => sagaSource({ evidenceGrade: 'decision', schemaVersion: 1 }));
      const { out, submit } = await runWorker(stores);
      expect(failures).toEqual([]);
      expect(submit).toHaveBeenCalledTimes(1);
      expect(out).toMatchObject({ code: 'scorecard_submitted' });
    }
  });
});

describe('the saga (no production caller; it must agree with the seam)', () => {
  function deps() {
    const findScorecardWriteOperation = vi.fn(async () => null);
    const enqueueOperation = vi.fn(async () => ({ status: 'inserted' }));
    return {
      enqueueOperation,
      deps: {
        gates: { enabled: true },
        stores: { findScorecardWriteOperation, enqueueOperation },
        client: {} as never,
        scale: { min: 1, max: 4 },
        applicationLinkId: LINK_ID,
        externalApplicationId: 'app_ext_1',
        aiScreeningStageId: 'stage_ai',
      } as unknown as SagaDeps,
    };
  }
  const LINE = thinCallLine(evidence())!;

  it('switch on: a thin source with its line is enqueued', async () => {
    vi.stubEnv(SWITCH, 'true');
    const d = deps();
    const out = await enqueueScorecard(sagaSource({ evidenceGrade: 'insufficient', summary: `${LINE}\nSynthetic summary.` }), d.deps);
    expect(out.status).toBe('scorecard_enqueued');
    expect(d.enqueueOperation).toHaveBeenCalledTimes(1);
  });

  it('switch on: a thin source without its line is refused, with no store call', async () => {
    vi.stubEnv(SWITCH, 'true');
    const d = deps();
    expect(await enqueueScorecard(sagaSource({ evidenceGrade: 'insufficient' }), d.deps))
      .toEqual({ status: 'blocked_scorecard', reason: THIN_MARK_MISSING });
    expect(d.enqueueOperation).not.toHaveBeenCalled();
  });

  it('switch off: a thin source is held (evidence_insufficient), as before', async () => {
    vi.stubEnv(SWITCH, 'false');
    const d = deps();
    expect(await enqueueScorecard(sagaSource({ evidenceGrade: 'insufficient', summary: `${LINE}\nx` }), d.deps))
      .toEqual({ status: 'blocked_scorecard', reason: 'evidence_insufficient' });
    expect(d.enqueueOperation).not.toHaveBeenCalled();
  });
});

describe('the completion observer', () => {
  function deps() {
    const order: string[] = [];
    const markWritebackPending = vi.fn(async (_l: string, reason: string) => { order.push(`park:${reason}`); return { status: 'ok' }; });
    const enqueueScorecardWrite = vi.fn(async () => { order.push('scorecard'); return { status: 'inserted' }; });
    const enqueueRecommendationTag = vi.fn(async () => { order.push('tag'); return { status: 'inserted' }; });
    return {
      order,
      enqueueScorecardWrite,
      deps: {
        lookup: { findLinkBySessionId: async () => ({ id: LINK_ID, terminalState: null }) },
        stores: { markWritebackPending, enqueueScorecardWrite, enqueueRecommendationTag },
      },
    };
  }

  it('switch on: a thin row parks scorecard_write_pending and enqueues the scorecard, then the tag', async () => {
    vi.stubEnv(SWITCH, 'true');
    const d = deps();
    const out = await observeAshbyCompletion(SESSION_ID, d.deps, { evidenceGrade: 'insufficient' });
    expect(out).toEqual({ status: 'parked', applicationLinkId: LINK_ID });
    expect(d.order).toEqual(['park:scorecard_write_pending', 'scorecard', 'tag']);
    expect(d.enqueueScorecardWrite).toHaveBeenCalledWith(LINK_ID, SESSION_ID);
  });

  it('switch off: the held path, tag only', async () => {
    vi.stubEnv(SWITCH, 'false');
    const d = deps();
    const out = await observeAshbyCompletion(SESSION_ID, d.deps, { evidenceGrade: 'insufficient' });
    expect(out).toEqual({ status: 'held_insufficient_evidence', applicationLinkId: LINK_ID });
    expect(d.order).toEqual([`park:${EVIDENCE_INSUFFICIENT_REVIEW_REASON}`, 'tag']);
  });
});
