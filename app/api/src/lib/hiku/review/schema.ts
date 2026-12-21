/**
 * Ask Hiku's own review (M047 S3), design A3: the reviewer's JSON, as a strict zod schema with bounds, and a
 * parser that never throws on model text.
 *
 * The reviewer returns metrics (a level 1..4 or null, a finding and quoted evidence), the criteria of the
 * request (meets, does_not_meet, answered, unclear, not_asked), an optional "cannot judge" reason, a summary and an
 * injection flag. It does NOT return a verdict, an agreement or a confidence: the server works those out
 * (verdict.ts, confidence.ts), so the model cannot choose them.
 *
 * Metric keys are NOT listed here: they come from the job's scorecard (in production today communication,
 * compensation_fit, profile_relevance, shift_fitment, stability, work_from_office_fitment, and staff can add
 * more), so verify.ts checks them against the keys the packet carried. A CRITERION is whatever the user asked, in
 * their words (a check or an open question): four common ones have a stable id, every other one is
 * `custom:<12 hex>` (criteria.ts).
 */

import { z } from 'zod';

export const REVIEW_BOUNDS = Object.freeze({
  /** Scorecards hold at most 20 metrics (lib/scorecards/contracts.ts SCORECARD_MAX_METRICS). */
  metrics: 20,
  metricEvidence: 4,
  criteria: 16,
  criterionEvidence: 3,
  finding: 400,
  criterionFinding: 300,
  quote: 120,
  summary: 600,
  /** The packet shows at most this many turns (it cuts the middle of long calls). */
  turn: 5_000,
  /** The reviewer's whole reply, in characters, before it is parsed. */
  rawReply: 100_000,
});

/** A metric key as the scorecard names them (lib/scorecards/domain.ts validateRoleMetrics). */
export const METRIC_KEY_RE = /^[a-z][a-z0-9_]{1,62}$/;
/** The stable ids of the commonest criteria; any other criterion is `custom:` and 12 hex characters (migration 0229's CHECK). */
export const CLOSED_CRITERION_KEYS = ['notice_ready_to_join', 'compensation_negotiable', 'night_shift_ok', 'domain_relevance'] as const;
export type ClosedCriterionKey = (typeof CLOSED_CRITERION_KEYS)[number];
export const CRITERION_KEY_RE = /^(?:notice_ready_to_join|compensation_negotiable|night_shift_ok|domain_relevance|custom:[0-9a-f]{12})$/;

/** meets / does_not_meet answer a check; `answered` is an open question whose answer is in the finding; unclear and not_asked apply to both. */
export const CRITERION_RESULTS = ['meets', 'does_not_meet', 'answered', 'unclear', 'not_asked'] as const;
export type CriterionResult = (typeof CRITERION_RESULTS)[number];
export const CANNOT_JUDGE_REASONS = ['too_little_speech', 'transcript_unusable', 'wrong_person', 'other'] as const;
export type CannotJudgeReason = (typeof CANNOT_JUDGE_REASONS)[number];

const evidenceItem = z.object({
  turn: z.number().int().min(1).max(REVIEW_BOUNDS.turn),
  quote: z.string().max(REVIEW_BOUNDS.quote),
}).strict();

const metricItem = z.object({
  key: z.string().regex(METRIC_KEY_RE),
  level: z.number().int().min(1).max(4).nullable(),
  finding: z.string().max(REVIEW_BOUNDS.finding),
  evidence: z.array(evidenceItem).max(REVIEW_BOUNDS.metricEvidence),
}).strict();

const criterionItem = z.object({
  key: z.string().regex(CRITERION_KEY_RE),
  result: z.enum(CRITERION_RESULTS),
  finding: z.string().max(REVIEW_BOUNDS.criterionFinding),
  evidence: z.array(evidenceItem).max(REVIEW_BOUNDS.criterionEvidence),
}).strict();

export const reviewerOutputSchema = z.object({
  metrics: z.array(metricItem).max(REVIEW_BOUNDS.metrics),
  criteria: z.array(criterionItem).max(REVIEW_BOUNDS.criteria),
  cannot_judge: z.enum(CANNOT_JUDGE_REASONS).nullable(),
  summary: z.string().max(REVIEW_BOUNDS.summary),
  injection_seen: z.boolean(),
}).strict();

export type ReviewerEvidence = z.infer<typeof evidenceItem>;
export type ReviewerMetric = z.infer<typeof metricItem>;
export type ReviewerCriterion = z.infer<typeof criterionItem>;
export type ReviewerOutput = z.infer<typeof reviewerOutputSchema>;

export type ReviewerParseCode = 'empty' | 'too_large' | 'not_json' | 'bad_shape';
export type ReviewerParse =
  | { ok: true; value: ReviewerOutput }
  /** `path` names the field that failed (for example `metrics.0.evidence.1.quote`); it never holds model text. */
  | { ok: false; code: ReviewerParseCode; path?: string };

/** The JSON text inside a ```json fence when the reply has one, else the reply. */
function unfence(text: string): string {
  const fenced = /```[a-zA-Z]*\s*([\s\S]*?)```/.exec(text);
  return fenced ? fenced[1]! : text;
}

function tryJson(text: string): { ok: true; value: unknown } | { ok: false } {
  try {
    return { ok: true, value: JSON.parse(text) as unknown };
  } catch {
    return { ok: false };
  }
}

/** A short, safe path (`metrics.0.finding`): digits and plain key names only, never model text. */
function safePath(path: ReadonlyArray<PropertyKey>): string {
  return path.map((p) => (typeof p === 'number' ? String(p) : typeof p === 'string' && /^[a-z_]{1,40}$/.test(p) ? p : '?')).join('.');
}

/**
 * The reviewer's reply as a typed value, or a short code. Accepts a bare JSON object, one wrapped in a code
 * fence, or one with a few words around it (the outermost braces). Never throws, whatever the model wrote.
 */
export function parseReviewerOutput(reply: unknown): ReviewerParse {
  if (typeof reply !== 'string' || reply.trim() === '') return { ok: false, code: 'empty' };
  if (reply.length > REVIEW_BOUNDS.rawReply) return { ok: false, code: 'too_large' };
  try {
    const stripped = unfence(reply).trim();
    let parsed = tryJson(stripped);
    if (!parsed.ok) {
      const from = stripped.indexOf('{');
      const to = stripped.lastIndexOf('}');
      if (from !== -1 && to > from) parsed = tryJson(stripped.slice(from, to + 1));
    }
    if (!parsed.ok) return { ok: false, code: 'not_json' };
    const checked = reviewerOutputSchema.safeParse(parsed.value);
    if (checked.success) return { ok: true, value: checked.data };
    const first = checked.error.issues[0];
    return { ok: false, code: 'bad_shape', path: first ? safePath(first.path) : undefined };
  } catch {
    return { ok: false, code: 'bad_shape' };
  }
}
