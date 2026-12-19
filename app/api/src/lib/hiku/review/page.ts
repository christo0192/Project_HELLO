/**
 * Ask Hiku's own review (M047): what the candidate page may show of a stored review.
 *
 * `reviewPageView` is the page's view of ONE candidate's current review. It reads through the review loader
 * (the refusal facts) and the review store (the one current review), and answers one of three states:
 *
 *   none      an open restriction or erasure request (it wins over everything), no such candidate, or no review: the
 *             page shows nothing
 *   withheld  a review exists but the decision-use block (an open appeal) is on: the page says so in one line and
 *             carries no opinion field
 *   review    the review as the page shows it
 *
 * The answer is built field by field (an allow-list), so it never carries an audit id (who asked, which
 * conversation, which run, what it cost) or a prompt or packet hash. Verdict, agreement and Christy's
 * recommendation are only present when `showVerdict` is true (HIKU_REVIEW_SHOW_VERDICT). A review changes nothing
 * in the scorecard, the verdict or Ashby. The route that calls this is thin: the switch, the owner scoping and
 * the role are checked there; every read of the review objects stays in this folder.
 */

import { PACKET_VERSION } from './packet.js';
import { loadReviewerPrompt } from './prompt.js';
import type { ReviewLoader } from './load.js';
import { isReviewStale, type ReviewDb, type StoredReview } from './store.js';
import type { Agreement, HikuVerdict, ScorerRecommendation } from './verdict.js';

/** The confidence_basis keys the page may read (numbers, booleans and one short code; the same set the chat tools use). */
export const PAGE_BASIS_KEYS = ['answered_ratio', 'substantive_turns', 'transcript_cut', 'session_completed', 'scorer_partial', 'decisive_total', 'decisive_with_quote', 'quotes_kept', 'quotes_dropped', 'dropped_share', 'cannot_judge_reason'] as const;

export interface PageEvidence {
  turn: number;
  quote: string;
}

export interface PageMetric {
  key: string | null;
  name: string;
  level: number | null;
  scorer_level: number | null;
  finding: string;
  evidence: PageEvidence[];
}

export interface PageCriterion {
  key: string | null;
  label: string;
  result: string | null;
  finding: string;
  evidence: PageEvidence[];
  confidence: string | null;
}

export type ReviewPageView =
  | { state: 'none' }
  | { state: 'withheld' }
  | {
      state: 'review';
      stale: boolean;
      reviewed_at: string;
      confidence: 'high' | 'medium' | 'low';
      confidence_basis: Record<string, number | boolean | string | null>;
      verdict_shown: boolean;
      verdict?: HikuVerdict;
      agreement?: Agreement;
      scorer_recommendation?: ScorerRecommendation | null;
      summary: string;
      metrics: PageMetric[];
      criteria: PageCriterion[];
      quotes_dropped: number;
      model: string | null;
    };

export interface ReviewPageDeps {
  loader: Pick<ReviewLoader, 'precheck'>;
  db: Pick<ReviewDb, 'current'>;
  /** HIKU_REVIEW_SHOW_VERDICT, read by the caller at request time. */
  showVerdict: boolean;
  /** The reviewer prompt's hash now in force, or null when it cannot be told (then only the other two rules apply). */
  promptSha: string | null;
  now: number;
}

type Row = Record<string, unknown>;
const obj = (v: unknown): Row | null => (v && typeof v === 'object' && !Array.isArray(v) ? (v as Row) : null);
const text = (v: unknown, max: number): string => (typeof v === 'string' ? v.slice(0, max) : '');
const num = (v: unknown): number | null => (typeof v === 'number' && Number.isFinite(v) ? v : null);
const code = (v: unknown, max = 63): string | null => (typeof v === 'string' && /^[a-z0-9_:.\-]{1,64}$/.test(v) ? v.slice(0, max) : null);

function evidenceOf(v: unknown): PageEvidence[] {
  return (Array.isArray(v) ? v : []).slice(0, 6).flatMap((e) => {
    const o = obj(e);
    const turn = num(o?.turn);
    const quote = text(o?.quote, 400);
    return turn !== null && quote !== '' ? [{ turn, quote }] : [];
  });
}

function basisOf(v: unknown): Record<string, number | boolean | string | null> {
  const b = obj(v) ?? {};
  const out: Record<string, number | boolean | string | null> = {};
  for (const k of PAGE_BASIS_KEYS) {
    const x = b[k];
    if (typeof x === 'number' && Number.isFinite(x)) out[k] = x;
    else if (typeof x === 'boolean') out[k] = x;
    else if (typeof x === 'string') out[k] = code(x, 40);
  }
  return out;
}

export function shapeStoredReview(r: StoredReview, stale: boolean, showVerdict: boolean): Extract<ReviewPageView, { state: 'review' }> {
  const metrics = (Array.isArray(r.metrics) ? r.metrics : []).slice(0, 20).flatMap((m): PageMetric[] => {
    const o = obj(m);
    return o ? [{ key: code(o.key), name: text(o.name, 80), level: num(o.level), scorer_level: num(o.scorer_level), finding: text(o.finding, 600), evidence: evidenceOf(o.evidence) }] : [];
  });
  return {
    state: 'review',
    stale,
    reviewed_at: r.createdAt,
    confidence: r.confidence,
    confidence_basis: basisOf(r.confidenceBasis),
    verdict_shown: showVerdict,
    ...(showVerdict ? { verdict: r.verdict, agreement: r.agreement, scorer_recommendation: r.scorerRecommendation } : {}),
    summary: text(r.summary, 2_000),
    metrics,
    criteria: r.criteria.slice(0, 16).map((c) => ({ key: code(c.key, 40), label: text(c.label, 120), result: code(c.result, 40), finding: text(c.finding, 600), evidence: evidenceOf(c.evidence), confidence: code(c.confidence, 20) })),
    quotes_dropped: r.quotesDropped,
    model: text(r.model, 100) || null,
  };
}

export async function reviewPageView(candidateId: string, deps: ReviewPageDeps): Promise<ReviewPageView> {
  const id = candidateId.toLowerCase();
  const pre = (await deps.loader.precheck([id])).get(id);
  const exists = pre?.facts ? pre.facts.exists : pre?.code !== 'not_found';
  const restricted = pre?.facts ? pre.facts.restricted : pre?.code === 'restricted';
  const blocked = pre?.facts ? pre.facts.blocked : pre?.code === 'decision_blocked';
  // The order of the fences: an open restriction or erasure request wins over everything; then no review at all;
  // only then an appeal. So "withheld" is said only when a review exists, and a candidate with both shows nothing.
  if (!pre || !exists || restricted) return { state: 'none' };
  const review = (await deps.db.current([id])).get(id) ?? null;
  if (!review) return { state: 'none' };
  if (blocked) return { state: 'withheld' };
  const stale = isReviewStale(review, pre.latestAssessmentId, deps.now)
    || review.packetVersion !== PACKET_VERSION
    || (deps.promptSha !== null && review.reviewerPromptSha256 !== deps.promptSha);
  return shapeStoredReview(review, stale, deps.showVerdict);
}

let promptShaMemo: string | null | undefined;

/** The reviewer prompt's hash now in force (read once), or null when the prompt file cannot be read. */
export function currentReviewerPromptSha(): string | null {
  if (promptShaMemo === undefined) {
    try {
      promptShaMemo = loadReviewerPrompt().sha;
    } catch {
      promptShaMemo = null;
    }
  }
  return promptShaMemo;
}
