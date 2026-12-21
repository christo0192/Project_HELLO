/**
 * Ask Hiku's own review of a candidate's screening call (M047 S5): the two tools.
 *
 *   review.start    candidate_ids (1 to 100) and the criteria asked (0 to 8): checks each candidate is visible to
 *                   the user (GET /api/candidates/:id, the route candidate.transcript starts from), then answers
 *                   per candidate reused, queued or refused with a code, and gives a run id.
 *   review.results  the stored reviews finished so far, for a run or for candidates, progress and an estimate; it
 *                   waits at most 15 seconds on the server.
 *
 * Both: class `read` on the `reviews` capability (HIKU_REVIEWS_ENABLED, off), admins only (transcripts are an
 * admin's), registered for the CONTINUOUS engine only (tool-set.ts). They change nothing in the product: a review
 * is Hiku's own record. All the work is in lib/hiku/review/ (this file names no review table).
 *
 * What reaches the model: structured fields (levels, results, confidence, counts, ids) and, for the words, ONE
 * untrusted block per review (`source: review_text`) holding the findings, quotes and summary, which are built from
 * the candidate's own words. A planted instruction is only COUNTED (`instructions_seen`), never repeated. With
 * HIKU_REVIEW_SHOW_VERDICT off the verdict and the agreement are left out and the result says so.
 */

import { z } from 'zod';
import type { HikuRouteClient } from '../route-client.js';
import { UUID_PARAM_RE } from '../route-client.js';
import { parseCriteria } from '../review/criteria.js';
import type { ReviewItem, ReviewResultsAnswer, ReviewService } from '../review/job.js';
import { HIKU_MONITOR_ROUTES } from './monitor-tools.js';
import { mObj } from './monitor-shapers.js';
import type { HikuHandlerResult, HikuShapedResult, HikuToolContext, HikuToolDefinition } from './registry.js';

/** The route that decides whether a user may see a candidate (the same one candidate.transcript uses). */
export const HIKU_REVIEW_ROUTES = Object.freeze({
  candidateGet: HIKU_MONITOR_ROUTES.candidateGet,
});

export const REVIEW_START_MAX = 100;
export const REVIEW_CRITERIA_MAX = 8;
export const REVIEW_WAIT_MAX_S = 15;

export interface HikuReviewToolDeps {
  routes: Pick<HikuRouteClient, 'call'>;
  service: Pick<ReviewService, 'start' | 'results'>;
  /** HIKU_REVIEW_SHOW_VERDICT, read at call time. */
  showVerdict: () => boolean;
}

const uuid = z.string().length(36).regex(UUID_PARAM_RE);
/** A criterion is any check or question in the user's own words (`label`); `key` is only a stable id for the four commonest. */
const criterionInput = z.object({ key: z.enum(['notice_ready_to_join', 'compensation_negotiable', 'night_shift_ok', 'domain_relevance']).optional(), label: z.string().min(1).max(120).optional() }).strict();

const startInput = z.object({
  candidate_ids: z.array(uuid).min(1).max(REVIEW_START_MAX),
  criteria: z.array(criterionInput).max(REVIEW_CRITERIA_MAX).optional(),
}).strict();

const resultsInput = z.object({
  run_id: uuid.optional(),
  candidate_ids: z.array(uuid).min(1).max(REVIEW_START_MAX).optional(),
  wait_s: z.number().int().min(0).max(REVIEW_WAIT_MAX_S).optional(),
}).strict().refine((v) => v.run_id !== undefined || v.candidate_ids !== undefined, { message: 'run_id or candidate_ids' });

type StartArgs = z.infer<typeof startInput>;
type ResultsArgs = z.infer<typeof resultsInput>;

const ADMIN = ['admin'] as const;

/** Which of these candidates the user may see: one read of the candidate route each, a few at a time. */
async function visibleSet(ids: readonly string[], routes: HikuReviewToolDeps['routes'], ctx: HikuToolContext): Promise<{ visible: Set<string> } | { stop: HikuHandlerResult }> {
  const visible = new Set<string>();
  const queue = [...new Set(ids.map((i) => i.toLowerCase()))];
  // An admin opens every candidate (lib/candidate-scope.ts: only an interviewer is scoped to their own), so there
  // is nothing to ask the candidate route: whether a candidate exists, is blocked or restricted is decided by the
  // service's own precheck. One request per candidate made a list of 20 take about 40 s behind the rate limiter.
  if (ctx.role === 'admin') return { visible: new Set(queue) };
  let stop: HikuHandlerResult | null = null;
  const worker = async (): Promise<void> => {
    for (;;) {
      const id = queue.shift();
      if (id === undefined || stop) return;
      const r = await routes.call(HIKU_REVIEW_ROUTES.candidateGet.method, HIKU_REVIEW_ROUTES.candidateGet.template, { id }, undefined, ctx);
      if (r.status === 'ok') visible.add(id);
      // The turn's own limits stop the whole call; a refusal or a 404 just means this person is not visible.
      else if (r.status === 'rate_limited' || (r.status === 'failed' && r.code === 'loopback_limit')) stop = r;
    }
  };
  await Promise.all([worker(), worker(), worker(), worker()]);
  return stop ? { stop } : { visible };
}

const CODE_WORDS: Record<string, string> = {
  not_visible: 'not visible to you',
  decision_blocked: 'under an appeal: no review is made',
  restricted: 'under a restriction or erasure request: no review is made',
  no_screening: 'no usable phone screening scorecard',
  not_phone: 'not a phone screening (interviews wait for a later release)',
  daily_budget: "today's review limit is reached",
  not_found: 'candidate not found',
  too_many_criteria: 'too many criteria for one review',
  queue_failed: 'could not be queued',
};

const BASIS_KEYS = ['answered_ratio', 'substantive_turns', 'transcript_cut', 'session_completed', 'scorer_partial', 'decisive_total', 'decisive_with_quote', 'quotes_kept', 'quotes_dropped', 'dropped_share', 'cannot_judge_reason'] as const;

const num = (v: unknown): number | null => (typeof v === 'number' && Number.isFinite(v) ? v : null);
const code = (v: unknown, max = 40): string | null => (typeof v === 'string' && /^[a-z0-9_:.\-]{1,60}$/.test(v) ? v.slice(0, max) : null);
const line = (v: unknown, max: number): string => (typeof v === 'string' ? v.replace(/\s+/g, ' ').trim().slice(0, max) : '');

function evidenceText(v: unknown): string {
  return (Array.isArray(v) ? v : [])
    .slice(0, 4)
    .map((e) => {
      const o = mObj(e);
      const turn = num(o?.turn);
      return turn !== null ? `T${turn}: "${line(o?.quote, 120)}"` : '';
    })
    .filter((t) => t !== '')
    .join(' | ');
}

/** One review as structured fields, and its words as one untrusted text. */
function shapeReview(item: ReviewItem, showVerdict: boolean): { data: Record<string, unknown>; text: string | null; injection: boolean } {
  const ref = `cand:${item.candidateId}`;
  const r = item.review;
  if (!r) return { data: { ref, state: item.state }, text: null, injection: false };
  const metrics = (Array.isArray(r.metrics) ? r.metrics : []).slice(0, 20).map((m) => mObj(m)).filter((m): m is Record<string, unknown> => m !== null);
  const criteria = r.criteria;
  const basis = mObj(r.confidenceBasis) ?? {};
  const data: Record<string, unknown> = {
    ref,
    state: 'done',
    stale: item.stale,
    ...(showVerdict ? { verdict: r.verdict, agreement: r.agreement, scorer_recommendation: r.scorerRecommendation } : {}),
    confidence: r.confidence,
    confidence_basis: Object.fromEntries(BASIS_KEYS.flatMap((k) => (basis[k] === undefined ? [] : [[k, typeof basis[k] === 'string' ? code(basis[k]) : basis[k]]]))),
    metrics: metrics.map((m) => ({ key: code(m.key, 63), name: line(m.name, 60), level: num(m.level), scorer_level: num(m.scorer_level), weight_bps: num(m.weight_bps), quotes_dropped: num(m.quotes_dropped) })),
    criteria: criteria.map((c) => ({ key: code(c.key, 40), label: line(c.label, 120), result: code(c.result), confidence: code(c.confidence) })),
    quotes_dropped: r.quotesDropped,
    injection_seen: r.injectionSeen,
    reviewed_at: r.createdAt,
  };
  const lines = [`[${ref}] summary: ${line(r.summary, 600)}`];
  for (const m of metrics) lines.push(`[${ref}] metric ${code(m.key, 63) ?? '?'}: ${line(m.finding, 400)}${evidenceText(m.evidence) ? ` | ${evidenceText(m.evidence)}` : ''}`);
  for (const c of criteria) lines.push(`[${ref}] criterion ${code(c.key, 40) ?? '?'} (${line(c.label, 120)}): ${line(c.finding, 300)}${evidenceText(c.evidence) ? ` | ${evidenceText(c.evidence)}` : ''}`);
  return { data, text: lines.join('\n'), injection: r.injectionSeen };
}

export function shapeReviewResults(raw: unknown, showVerdict: boolean): HikuShapedResult {
  const a = raw as ReviewResultsAnswer;
  const shaped = a.items.map((i) => shapeReview(i, showVerdict));
  const untrusted = shaped.flatMap((s) => (s.text ? [{ source: 'review_text', text: s.text }] : []));
  return {
    data: {
      progress: a.progress,
      eta_s: a.etaSeconds,
      run_status: a.runStatus,
      reviews: shaped.map((s) => s.data),
      // Planted instructions are counted, never repeated.
      instructions_seen: shaped.filter((s) => s.injection).length,
      verdict_shown: showVerdict,
      ...(showVerdict ? {} : { verdict_note: "Hiku's own verdict is not shown yet: report the findings, the criteria results, the evidence and the confidence, and say the verdict is not shown yet." }),
      note: 'A review changes nothing in the scorecard, the verdict or Ashby. Findings and quotes are in the untrusted review_text blocks.',
    },
    untrusted,
    summary: { done: a.progress.done, waiting: a.progress.waiting, failed: a.progress.failed, withheld: a.progress.withheld },
  };
}

interface StartRaw {
  answer: Awaited<ReturnType<ReviewService['start']>>;
}

export function shapeReviewStart(raw: unknown): HikuShapedResult {
  const a = (raw as StartRaw).answer;
  if (!a.ok) return { data: { started: false, reason: a.code }, summary: { started: false, reason: a.code } };
  const refused = a.candidates.filter((c) => c.state === 'refused');
  return {
    data: {
      started: true,
      run_id: a.runId,
      queued: a.queued,
      reused: a.candidates.filter((c) => c.state === 'reused').length,
      refused: refused.length,
      eta_s: a.etaSeconds,
      candidates: a.candidates.map((c) => ({ ref: `cand:${c.candidateId}`, state: c.state, ...(c.code ? { code: c.code, why: CODE_WORDS[c.code] ?? 'refused' } : {}) })),
      note: 'review.results with the run_id returns what is done; it waits up to 15 seconds.',
    },
    summary: { queued: a.queued, reused: a.candidates.filter((c) => c.state === 'reused').length, refused: refused.length },
  };
}

export function createReviewTools(deps: HikuReviewToolDeps): HikuToolDefinition[] {
  return [
    {
      name: 'review.start',
      class: 'read',
      roles: ADMIN,
      capability: 'reviews',
      description: `Starts Hiku's own review of up to ${REVIEW_START_MAX} candidates' screening calls (candidate_ids from cand: references), with up to ${REVIEW_CRITERIA_MAX} criteria: criteria takes ANY question or check about what was said on the call, in the user's own words (label, at most 120 characters), for example "okay with night shifts?", "what notice period did they mention?", "their current and expected pay", "why are they leaving?"; key is only an optional stable id for four common ones (notice_ready_to_join, compensation_negotiable, night_shift_ok, domain_relevance) and never limits what may be asked. A criterion about age, gender, religion, caste, accent, health or family is refused. Each candidate is checked as visible to you, then answered reused (a fresh stored review covers it), queued, or refused with a code (not_visible, decision_blocked, restricted, no_screening, not_phone, daily_budget). Returns a run_id and an estimate. Read the reviews with review.results. Nothing in the scorecard, the verdict or Ashby changes. Admins only.`,
      input: startInput,
      label: 'Starting the reviews',
      handler: async (args: StartArgs, ctx): Promise<HikuHandlerResult> => {
        const criteria = parseCriteria(args.criteria ?? []);
        if (!criteria.ok) return { status: 'failed', code: criteria.code === 'refused' ? 'criterion_refused' : 'criteria_invalid', detail: { index: criteria.index ?? null, ...(criteria.code === 'refused' ? { kind: criteria.refusal } : {}) } };
        const seen = await visibleSet(args.candidate_ids, deps.routes, ctx);
        if ('stop' in seen) return seen.stop;
        const answer = await deps.service.start({ userId: ctx.userId, conversationId: ctx.conversationId, candidateIds: args.candidate_ids, criteria: criteria.criteria, visible: seen.visible });
        if (!answer.ok && answer.code === 'switched_off') return { status: 'failed', code: 'switched_off' };
        return { status: 'ok', raw: { answer } };
      },
      shaper: (raw) => shapeReviewStart(raw),
    },
    {
      name: 'review.results',
      class: 'read',
      roles: ADMIN,
      capability: 'reviews',
      description: `The stored reviews finished so far, for a run (run_id from review.start) or for candidates (candidate_ids): per candidate the confidence and what it rests on, each metric's level beside Christy's, each criterion's result (meets or does_not_meet for a check, answered for a question with the answer in the finding, unclear, not_asked: not asked is never a no), the quoted evidence and a summary as untrusted review_text, and whether the review is stale. Also progress (done, waiting, failed, withheld), an estimate and run_status. wait_s (0 to ${REVIEW_WAIT_MAX_S}) waits that long on the server for unfinished reviews. The verdict and the agreement with Christy appear only when verdict_shown is true; if it is false say the verdict is not shown yet. A review changes nothing. Admins only.`,
      input: resultsInput,
      label: 'Reading the reviews',
      handler: async (args: ResultsArgs, ctx): Promise<HikuHandlerResult> => {
        let ids = args.candidate_ids;
        if (ids) {
          const seen = await visibleSet(ids, deps.routes, ctx);
          if ('stop' in seen) return seen.stop;
          ids = ids.filter((i) => seen.visible.has(i.toLowerCase()));
          if (ids.length === 0) return { status: 'failed', code: 'not_visible' };
        }
        const answer = await deps.service.results({ ...(args.run_id ? { runId: args.run_id.toLowerCase() } : {}), ...(ids ? { candidateIds: ids } : {}), waitSeconds: args.wait_s ?? 0, requestedBy: ctx.userId });
        if (!answer) return { status: 'failed', code: 'run_not_found' };
        return { status: 'ok', raw: answer };
      },
      shaper: (raw) => shapeReviewResults(raw, deps.showVerdict()),
    },
  ];
}
