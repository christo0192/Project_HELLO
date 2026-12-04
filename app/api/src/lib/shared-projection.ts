/**
 * M039: what a SHARED VIEWER is shown of one candidate. Pure: no I/O, no clock.
 *
 * Every object below is BUILT field by field from named fields; no database row
 * or read-model object is ever spread into the answer. What leaves (decision
 * D1): the verdict / recommendation, the overall score and, per metric, its
 * name, weight, score, evidence status and written reason. What never leaves:
 * an id of any kind, evidence quotes (`evidenceRefs` / `evidence`),
 * transcripts, recordings, scorer instructions or rubric text, provenance, raw
 * model output, contact details, the resume, HR status or actions.
 *
 * THE PHONE SCORECARD is the newest assessment that is not an R1 result (M5):
 * excluded when `assessments.source` is `r1` (0156), when its session is an R1
 * session (`interview_round_id` set), or when the R1 scorer stamped `raw.r1`.
 * The staff page's rule (web/src/lib/latest-screening-assessment.ts) plus the
 * `source` tag.
 *
 * THE R1 RESULT is the review read model's `shown` verdict (lib/r1/review.ts,
 * lib/r1/verdict.ts), never re-derived (M7): it already applies the
 * always-acts rule, the too-short floor, the latest attempt, the appeal hold
 * and consent withdrawal (rationales are already null after a withdrawal).
 *
 * WITHHELD: while an appeal blocks decision use, every score, verdict,
 * rationale and metric list is null, phone and R1 alike.
 */

import { EVIDENCE_REASONS } from './scorecards/evidence.js';
import { STAFF_LOCALE, type R1ReviewAssessment } from './r1/review.js';

type Row = Record<string, unknown>;

export type SharedRecommendation = 'advance' | 'hold' | 'reject' | 'human_review';

export interface SharedScorecardMetric {
  name: string | null;
  weight_bps: number | null;
  score: number | null;
  evidence_status: string | null;
  rationale: string | null;
}

export interface SharedPhoneDimensions {
  english: number | null;
  tone: number | null;
  communication: number | null;
  motivation: number | null;
  role_fit: number | null;
}

export interface SharedPhoneScorecard {
  scored_at: string | null;
  kind: 'v1' | 'v2';
  recommendation: SharedRecommendation | null;
  overall_score: number | null;
  score_scale_max: number | null;
  weighted_score: number | null;
  status: 'complete' | 'incomplete_evidence' | null;
  held: boolean;
  held_reason: string | null;
  partial: boolean;
  metrics: SharedScorecardMetric[];
  dimensions: SharedPhoneDimensions | null;
}

export interface SharedR1Result {
  state: 'verdict' | 'not_enough_roleplay' | 'not_scored';
  recommendation: 'advance' | 'hold' | 'reject' | null;
  overall: number | null;
  has_warnings: boolean;
}

export interface SharedR1Round {
  sent_at: string | null;
  status: 'invited' | 'in_progress' | 'completed' | 'expired' | 'cancelled' | null;
  channel: 'browser' | 'meet';
  result: SharedR1Result | null;
  scorecard: { scored_at: string | null; metrics: SharedScorecardMetric[] } | null;
}

export interface SharedCandidateView {
  candidate: { display_name: string | null; role_title: string | null };
  withheld: boolean;
  phone: { scorecard: SharedPhoneScorecard | null };
  r1: { rounds: SharedR1Round[] };
}

/** One R1 round as read for this projection: the round row and, when not withheld, its review's assessment. */
export interface SharedR1RoundInput {
  round: Row;
  /** The review read model's `assessment` (the one that decided the round), or null. */
  assessment: R1ReviewAssessment | null;
}

const isRecord = (value: unknown): value is Row =>
  typeof value === 'object' && value !== null && !Array.isArray(value);

const text = (value: unknown): string | null => (typeof value === 'string' && value !== '' ? value : null);

function num(value: unknown): number | null {
  if (value === null || value === undefined || value === '' || typeof value === 'boolean') return null;
  const n = Number(value);
  return Number.isFinite(n) ? n : null;
}

function oneOf<T extends string>(value: unknown, allowed: readonly T[]): T | null {
  return typeof value === 'string' && (allowed as readonly string[]).includes(value) ? (value as T) : null;
}

const VERDICTS = ['advance', 'hold', 'reject'] as const;
const PHONE_RECOMMENDATIONS = ['advance', 'hold', 'reject', 'human_review'] as const;
const SCORING_STATUSES = ['complete', 'incomplete_evidence'] as const;
const PHONE_EVIDENCE_STATUSES = ['scored', 'insufficient_evidence'] as const;
const ROUND_STATUSES = ['invited', 'in_progress', 'completed', 'expired', 'cancelled'] as const;
const SHOWN_STATES = ['verdict', 'not_enough_roleplay', 'not_scored'] as const;

/** Is this assessment an R1 result in any of the three ways it can say so (M5)? */
export function isR1Assessment(assessment: Row, r1SessionIds: ReadonlySet<string>): boolean {
  if (assessment.source === 'r1') return true;
  const sessionId = text(assessment.session_id);
  if (sessionId !== null && r1SessionIds.has(sessionId.toLowerCase())) return true;
  const raw = isRecord(assessment.raw) ? assessment.raw : null;
  return raw !== null && raw.r1 !== null && raw.r1 !== undefined;
}

/**
 * The phone scorecard: the newest assessment (`assessments` arrive newest
 * first) that is not an R1 result. Null when there is none.
 */
export function selectPhoneAssessment(sessions: readonly Row[], assessments: readonly Row[]): Row | null {
  const r1Sessions = new Set(
    sessions
      .filter((session) => session.interview_round_id !== null && session.interview_round_id !== undefined)
      .map((session) => String(session.id).toLowerCase()),
  );
  return assessments.find((assessment) => !isR1Assessment(assessment, r1Sessions)) ?? null;
}

function phoneMetric(value: unknown): SharedScorecardMetric | null {
  if (!isRecord(value)) return null;
  const metric = isRecord(value.metric) ? value.metric : {};
  return {
    name: text(metric.name),
    weight_bps: num(metric.weightBps),
    score: num(value.score),
    evidence_status: oneOf(value.evidenceStatus, PHONE_EVIDENCE_STATUSES),
    rationale: text(value.rationale),
  };
}

/** v2 metric results, in the role's display order when every metric states one, else as stored. */
function phoneMetrics(row: Row): SharedScorecardMetric[] {
  const raw = isRecord(row.raw) ? row.raw : {};
  const results = Array.isArray(row.metric_results)
    ? row.metric_results
    : Array.isArray(raw.metricResults) ? raw.metricResults : [];
  const orders = results.map((result) => (isRecord(result) && isRecord(result.metric) ? num(result.metric.displayOrder) : null));
  const indexed = results.map((result, index) => ({ result, index, order: orders[index] }));
  if (orders.every((order) => order !== null)) {
    indexed.sort((a, b) => (a.order as number) - (b.order as number) || a.index - b.index);
  }
  return indexed.map(({ result }) => phoneMetric(result)).filter((metric): metric is SharedScorecardMetric => metric !== null);
}

/** A v1 dimension's own `score`, when it has one. Notes, quotes and sub-signals stay behind. */
const dimensionScore = (value: unknown): number | null => (isRecord(value) ? num(value.score) : null);

/** The phone scorecard as shown. */
export function projectPhoneScorecard(row: Row): SharedPhoneScorecard {
  const raw = isRecord(row.raw) ? row.raw : {};
  const v2 = num(row.schema_version) === 2;
  const held = row.evidence_grade === 'insufficient';
  return {
    scored_at: text(row.created_at),
    kind: v2 ? 'v2' : 'v1',
    // v2 stores `human_review` as NULL in the column and truthfully in `raw`.
    recommendation: v2
      ? oneOf(raw.recommendation, PHONE_RECOMMENDATIONS) ?? oneOf(row.recommendation, VERDICTS)
      : oneOf(row.recommendation, VERDICTS),
    overall_score: num(row.overall_score),
    score_scale_max: num(row.score_scale_max),
    weighted_score: num(row.weighted_score_5),
    status: oneOf(row.scoring_status, SCORING_STATUSES),
    held,
    held_reason: held ? oneOf(row.evidence_reason, EVIDENCE_REASONS) : null,
    partial: row.partial === true,
    metrics: v2 ? phoneMetrics(row) : [],
    dimensions: v2
      ? null
      : {
          english: dimensionScore(row.english),
          tone: dimensionScore(row.tone),
          communication: dimensionScore(row.communication),
          motivation: dimensionScore(row.motivation),
          role_fit: dimensionScore(row.role_fit),
        },
  };
}

function r1Metric(metric: R1ReviewAssessment['metric_results'][number]): SharedScorecardMetric {
  return {
    name: text(metric.name),
    weight_bps: num(metric.weight_bps),
    score: num(metric.score),
    evidence_status: text(metric.evidence_status),
    rationale: text(metric.rationale),
  };
}

/** One R1 round as shown. `withheld` drops every result. */
export function projectR1Round(input: SharedR1RoundInput, withheld: boolean): SharedR1Round {
  const { round } = input;
  const assessment = withheld ? null : input.assessment;
  const shown = assessment?.shown ?? null;
  return {
    sent_at: text(round.created_at),
    status: oneOf(round.status, ROUND_STATUSES),
    channel: round.channel === 'meet' ? 'meet' : 'browser',
    result: shown
      ? {
          state: oneOf(shown.state, SHOWN_STATES) ?? 'not_scored',
          recommendation: oneOf(shown.recommendation, VERDICTS),
          overall: num(shown.overall),
          has_warnings: shown.has_warnings === true,
        }
      : null,
    scorecard: assessment
      ? {
          scored_at: text(assessment.created_at),
          metrics: (Array.isArray(assessment.metric_results) ? assessment.metric_results : []).map(r1Metric),
        }
      : null,
  };
}

/** The whole answer. The rounds arrive newest first and dry runs already removed by the caller. */
export function projectSharedCandidate(input: {
  candidate: Row;
  roleTitle: string | null;
  sessions: readonly Row[];
  assessments: readonly Row[];
  rounds: readonly SharedR1RoundInput[];
}): SharedCandidateView {
  const withheld = input.candidate.decision_use_blocked_at !== null && input.candidate.decision_use_blocked_at !== undefined;
  const phone = withheld ? null : selectPhoneAssessment(input.sessions, input.assessments);
  return {
    candidate: {
      display_name: text(input.candidate.name),
      role_title: input.roleTitle,
    },
    withheld,
    phone: { scorecard: phone ? projectPhoneScorecard(phone) : null },
    r1: {
      rounds: input.rounds
        .filter(({ round }) => round.consent_locale !== STAFF_LOCALE /* a staff dry run is never shown (D10) */)
        .map((round) => projectR1Round(round, withheld)),
    },
  };
}
