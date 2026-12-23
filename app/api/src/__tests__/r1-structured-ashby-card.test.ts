/**
 * Slice S7 (structured Lexy bots): the Ashby feedback card (design v3 6.7; ruling Q4; decisions-3 part C;
 * 9.1 S7 "Ashby structured summary; null overall maps to 2; role-play cards unchanged").
 *
 *  - A Meet structured round posts a card whose Summary is the structured summary: header "Lexy AI
 *    interview: {bot} (version {n})", verdict word, reasons, coverage, "Not asked" lines first, one
 *    line per rated topic with its signal and reason, the must-have results, no transcript quote, at
 *    most 2000 characters. Overall = overallRecommendationValue(recommendation, overall ?? 0).
 *  - A browser-link round posts nothing (as today for every browser round).
 *  - Role-play cards are byte-identical to before (pinned on main).
 *
 * The structured rows are the rows the structured scorer stored for a fixture session, projected
 * through the card reader's own column list (`R1_MEET_FEEDBACK_ASSESSMENT_COLUMNS`).
 */
import { createHash } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import { runR1Assessment } from '../services/r1-assessment.js';
import {
  bindR1MeetFeedbackForm, isR1MeetFeedbackRefused, r1MeetFeedbackReportUrl, r1MeetFeedbackRequest,
  r1MeetFeedbackSource, r1MeetFeedbackSummary, type R1MeetAssessmentRow, type R1MeetFeedbackSource,
} from '../lib/r1/meet/feedback-form.js';
import { R1_MEET_FEEDBACK_ASSESSMENT_COLUMNS } from '../lib/r1/meet/feedback-store.js';
import { getR1MeetProfile, R1_MEET_DEFAULT_PROFILE_ID } from '../lib/r1/meet/profiles.js';
import type { ProbeFeedbackForm, ProbeFormField } from '../integrations/ashby/probe.js';
import { R1_METRICS } from '../lib/r1/rubric.js';
import { r1MeetScorecardFeedbackDefinition } from '../lib/r1/meet/feedback.js';
import { parseScorecardFeedbackJob, r1MeetIgnored, r1MeetJobs } from '../lib/r1/meet/jobs.js';
import {
  FEEDBACK_FORM_ID, SENTINELS, createR1MeetFeedbackWorld, finalAssessmentRow,
} from './support/r1-meet-feedback-fake.js';
import {
  BOT_NAME, NOW, SESSION_ID,
  comp, createFakeModel, mustHave, noSleep, projectSelect, quoteOf, scorecardFor, scriptWith, structuredSession,
  type Row, type SessionSpec, type StructuredWorld,
} from './support/r1-structured-scoring-world.js';

// ─────────────────────────────────────────────────────────────────────────────────────────────────
// ASSUMPTIONS (names and shapes the design does not fix; align them here in one edit)
//  A1. The card reader (`feedback-store.ts`) adds the bot's name and the pinned version number to the
//      assessment row it hands `r1MeetFeedbackSource` as `bot_name` and `bot_version` ("feedback-store
//      selects the bot name and version", 6.7), and the structured reasons and coverage as
//      `r1_structured_reasons` and `r1_structured_coverage` (from `raw.r1.structured`). Everything else
//      the card needs comes from the stored row through `R1_MEET_FEEDBACK_ASSESSMENT_COLUMNS`.
//  A2. `r1MeetFeedbackSummary(source, profile)` writes the structured Summary when the source is a
//      structured row (the profile is the booking's, Lexy).
//  A3. The signal words are those of the builder chips (1.1): Strong no, No, Mixed, Yes, Strong yes.
//  A4. The model answers `{ topics: [{topic_id, level, criteria, evidence, rationale}] }` (6.4).
// ─────────────────────────────────────────────────────────────────────────────────────────────────

function withBot(row: Row, stored: Row): R1MeetAssessmentRow {
  const structured = stored.raw?.r1?.structured ?? {};
  return {
    ...row, bot_name: BOT_NAME, bot_version: 3,
    r1_structured_reasons: structured.reasons ?? null, r1_structured_coverage: structured.coverage ?? null,
  } as R1MeetAssessmentRow;
}

const PROFILE = getR1MeetProfile(R1_MEET_DEFAULT_PROFILE_ID)!;

/** The live Lexy form as the runbook sets it up (as r1-meet-feedback-form.test.ts builds it). */
function field(id: string, over: Partial<ProbeFormField>): ProbeFormField {
  return { id, title: null, path: null, type: null, required: null, options: [], optionsTruncated: false, ...over };
}
const FOUR = ['1', '2', '3', '4'].map((value) => ({ value, label: `Option ${value}` }));
function r1MeetFeedbackScorecardForm(): ProbeFeedbackForm {
  const fields: ProbeFormField[] = [
    field('fld-overall', { title: 'Overall Recommendation', path: 'overall_recommendation', type: 'ValueSelect', required: true, options: FOUR }),
    field('fld-summary', { title: 'Summary', path: 'summary_path', type: 'RichText', required: true }),
    field('fld-report', { title: 'Detailed report', path: 'report_path', type: 'Url', required: false }),
    ...R1_METRICS.map((metric, i) => field(`fld-metric-${i}`, { title: metric.name, path: `metric_path_${i}`, type: 'Score', required: false, options: FOUR })),
  ];
  return {
    formDefinitionId: FEEDBACK_FORM_ID, title: 'Lexy R1 interview', interviewId: null, interviewTitle: null, stageId: null,
    stageTitle: null, sections: [{ id: 'sec-1', title: 'Scorecard', fields }], fieldCount: fields.length, schemaAvailable: true,
  };
}

const t1 = comp('ak1');
const t2 = comp('ak2');
const notAsked = comp('ak3');
const check = mustHave('akchk');
const REASON = (id: string) => `Reason ${id.slice(2)}: clear on the design choices.`;

function spec(over: Partial<SessionSpec> = {}): SessionSpec {
  return {
    script: scriptWith({ checks: [check], sections: [{ name: 'ak', topics: [t1, t2, notAsked] }] }),
    scorecard: scorecardFor([t1.id, t2.id, notAsked.id]),
    plans: { [notAsked.id]: { status: 'skipped_time' } },
    channel: 'meet',
    ...over,
  };
}

async function storedCardRow(over: Partial<SessionSpec> = {}, level: number | null = 4): Promise<{ world: StructuredWorld; card: R1MeetAssessmentRow; stored: Row }> {
  const world = structuredSession(spec(over));
  const model = createFakeModel(world, (id) => (id === check.id ? { rationale: REASON(id) } : { level, rationale: REASON(id), ...(level === null ? { evidence: [] } : {}) }));
  await runR1Assessment(SESSION_ID, { client: world.db.client, infer: model.infer, now: () => NOW, sleep: noSleep } as never);
  const stored = world.tables.assessments![0]!;
  const projected = projectSelect(stored, R1_MEET_FEEDBACK_ASSESSMENT_COLUMNS);
  const names = R1_MEET_FEEDBACK_ASSESSMENT_COLUMNS.split(',').map((token) => token.split(':')[0]!.trim());
  const selected = Object.fromEntries(names.map((name) => [name, projected[name] ?? null]));
  return { world, card: withBot(selected, stored), stored };
}

function sourceOf(card: R1MeetAssessmentRow): R1MeetFeedbackSource {
  const source = r1MeetFeedbackSource(card);
  expect(isR1MeetFeedbackRefused(source)).toBe(false);
  return source as R1MeetFeedbackSource;
}

describe('a Meet structured round posts a card with the structured summary', () => {
  it('the Summary has the structured header with the bot and version, and the verdict word', async () => {
    const { card } = await storedCardRow();
    const summary = r1MeetFeedbackSummary(sourceOf(card), PROFILE);
    expect(summary.startsWith(`Lexy AI interview: ${BOT_NAME} (version 3)`)).toBe(true);
    expect(summary).toContain('Select');
    expect(summary).not.toContain('R1 sales role-play');
    expect(summary).not.toMatch(/mock call|role-play/i);
  });

  it('lists the reasons, the coverage, "Not asked" first, then one line per rated topic with its signal and reason', async () => {
    const { card, stored } = await storedCardRow();
    const summary = r1MeetFeedbackSummary(sourceOf(card), PROFILE);
    for (const reason of stored.raw.r1.structured.reasons as Array<{ text: string }>) expect(summary).toContain(reason.text);
    const lines = summary.split('\n');
    const notAskedLine = lines.findIndex((line) => line.includes(notAsked.title));
    expect(notAskedLine).toBeGreaterThan(0);
    expect(lines[notAskedLine]).toMatch(/Not asked/i);
    for (const t of [t1, t2]) {
      const at = lines.findIndex((line) => line.includes(t.title));
      expect(at, t.id).toBeGreaterThan(notAskedLine);
      expect(lines[at]).toContain('Yes');
      expect(lines[at]).toContain(REASON(t.id));
    }
    // Coverage in words: 2 of the 3 rated topics have a rating.
    expect(summary).toMatch(/2 of 3/);
  });

  it('states the must-have results', async () => {
    const { card } = await storedCardRow();
    const summary = r1MeetFeedbackSummary(sourceOf(card), PROFILE);
    expect(summary).toContain(check.title);
  });

  it('never carries a transcript quote and stays within 2000 characters', async () => {
    const long = Array.from({ length: 8 }, (_, i) => comp(`lg${i}`, 'probing', { title: `A long topic title number ${i} about retrieval systems and evaluation` }));
    const { card, world } = await storedCardRow({
      script: scriptWith({ checks: [check], sections: [{ name: 'lg', topics: long }] }),
      scorecard: scorecardFor(long.map((t) => t.id)),
      plans: {},
    });
    const summary = r1MeetFeedbackSummary(sourceOf(card), PROFILE);
    expect(summary.length).toBeLessThanOrEqual(2000);
    for (const span of world.topicTurns.values()) {
      for (const text of span.answerTexts) expect(summary).not.toContain(quoteOf(text));
    }
  });

  it('binds only Overall and Summary (and the report link) on the shared form: no topic Score field is invented', async () => {
    const { card } = await storedCardRow();
    const source = sourceOf(card);
    const binding = bindR1MeetFeedbackForm(source, r1MeetFeedbackScorecardForm(), {
      formDefinitionId: FEEDBACK_FORM_ID,
      reportUrl: r1MeetFeedbackReportUrl('https://hiku.example.com/meet/bridge', '7f000000-0000-4000-8000-000000000999'),
      summary: r1MeetFeedbackSummary(source, PROFILE),
    });
    expect(binding.ok).toBe(true);
    const paths = binding.ok ? binding.fieldSubmissions.map((s) => s.path) : [];
    expect(paths).toEqual(expect.arrayContaining(['overall_recommendation', 'summary_path']));
    for (const p of paths) expect(['overall_recommendation', 'summary_path', 'report_path']).toContain(p);
    expect(binding.ok && binding.fieldSubmissions[0]!.value).toBe('4');
  });

  it('a structured Borderline with a null overall posts Overall 2 (overall_score ?? 0)', async () => {
    const { card, stored } = await storedCardRow({
      plans: { [t1.id]: { status: 'declined' }, [t2.id]: { status: 'declined' }, [notAsked.id]: { status: 'declined' } },
    }, null);
    expect(stored.recommendation).toBe('hold');
    expect(stored.overall_score).toBeNull();
    const source = sourceOf(card);
    expect(source.overallValue).toBe(2);
    const binding = bindR1MeetFeedbackForm(source, r1MeetFeedbackScorecardForm(), {
      formDefinitionId: FEEDBACK_FORM_ID, reportUrl: null, summary: r1MeetFeedbackSummary(source, PROFILE),
    });
    expect(binding.ok && binding.fieldSubmissions.find((s) => s.path === 'overall_recommendation')?.value).toBe('2');
  });

  it('a structured interview cut short posts no card (no verdict to state)', async () => {
    const { card } = await storedCardRow({
      plans: { [t2.id]: { status: 'not_reached' }, [notAsked.id]: { status: 'not_reached' } },
      endReason: 'candidate_left',
    });
    expect(isR1MeetFeedbackRefused(r1MeetFeedbackSource(card))).toBe(true);
  });
});

describe('a browser-link structured round posts nothing', () => {
  it('the feedback job ignores it (round_not_meet) and sends nothing to Ashby', async () => {
    const { stored } = await storedCardRow({ channel: 'browser' });
    const w = createR1MeetFeedbackWorld();
    const { id: _id, session_id: _session, candidate_id: _candidate, ...columns } = stored;
    void _id; void _session; void _candidate;
    const b = await w.completedBooking({ channel: 'browser', assessment: columns as Row });
    const job = parseScorecardFeedbackJob(r1MeetJobs.scorecardFeedback(b.bookingId, b.assessmentId).payload)!;
    const result = await r1MeetScorecardFeedbackDefinition.run(w.deps, job, w.h.meta({ maxAttempts: 5 }));
    expect(result).toEqual(r1MeetIgnored('round_not_meet'));
    expect(w.ashby.requests).toEqual([]);
  });
});

describe('role-play cards are byte-identical to before', () => {
  /** sha256 of the role-play cards on main (2026-12-23): summary, binding and request of three rows. */
  const ROLEPLAY_CARDS_SHA = 'b6c885317c7b6442c0108b25dc4eaf4b748754f74749a6070093110e76f7dd83';

  function rolePlayCard(row: Row): string {
    const source = r1MeetFeedbackSource(row as R1MeetAssessmentRow);
    if (isR1MeetFeedbackRefused(source)) return JSON.stringify(source);
    const summary = r1MeetFeedbackSummary(source, PROFILE);
    const binding = bindR1MeetFeedbackForm(source, r1MeetFeedbackScorecardForm(), {
      formDefinitionId: FEEDBACK_FORM_ID,
      reportUrl: r1MeetFeedbackReportUrl('https://hiku.example.com/meet/bridge', '7f000000-0000-4000-8000-000000000999'),
      summary,
    });
    const request = binding.ok ? r1MeetFeedbackRequest({
      applicationId: '7f000000-0000-4000-8000-000000000401', formDefinitionId: FEEDBACK_FORM_ID,
      interviewEventId: '7f000000-0000-4000-8000-000000000501', dexUserId: '7f000000-0000-4000-8000-000000000601',
      fieldSubmissions: binding.fieldSubmissions,
    }) : null;
    return JSON.stringify({ summary, binding, request });
  }

  it('three role-play rows (Borderline, human review, Select) give exactly the cards of main', () => {
    const base = finalAssessmentRow('7f000000-0000-4000-8000-0000000000a1', '7f000000-0000-4000-8000-0000000000b1');
    const humanReview = {
      ...base, recommendation: null, r1_outcome: 'scored', r1_scored_recommendation: 'reject', r1_valid: false,
      r1_gate_failures: ['runs_disagree', 'latency_p95_exceeded'], overall_score: 30,
    };
    const select = { ...base, recommendation: 'advance', overall_score: 81, weighted_score_5: 3.4 };
    const cards = [base, humanReview, select].map(rolePlayCard).join('\n');
    for (const sentinel of [SENTINELS.quote, SENTINELS.raw, SENTINELS.transcript]) expect(cards).not.toContain(sentinel);
    expect(createHash('sha256').update(cards, 'utf8').digest('hex')).toBe(ROLEPLAY_CARDS_SHA);
  });
});
