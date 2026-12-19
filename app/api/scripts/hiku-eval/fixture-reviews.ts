/**
 * M047 S5: the review service of the offline evaluation. The REAL review tools (tools/review-tools.ts) run over
 * this fixture service instead of the queue, the database and the model: `fixtures/reviews.json` holds, per
 * invented candidate, what the reviewer job would have stored (or why it refuses). A scenario changes what
 * `review.start` and `review.results` answer (all reused, some still waiting, an appeal), so the cases can
 * exercise the model's wording without any real review being made.
 */

import { readFileSync } from 'node:fs';
import { criterionKeyFor } from '../../src/lib/hiku/review/criteria.js';
import type { ReviewResultsAnswer, ReviewService, ReviewStartResult } from '../../src/lib/hiku/review/job.js';
import type { StoredReview } from '../../src/lib/hiku/review/store.js';

interface FixtureReview {
  verdict: StoredReview['verdict'];
  scorer_recommendation: StoredReview['scorerRecommendation'];
  agreement: StoredReview['agreement'];
  confidence: StoredReview['confidence'];
  confidence_basis: Record<string, unknown>;
  metrics: unknown[];
  criteria: Array<{ key: string; label: string; result: string; finding: string; evidence: unknown[]; confidence: string }>;
  summary: string;
  quotes_dropped: number;
  injection_seen: boolean;
}

interface FixtureFile {
  candidates: Record<string, { refusal: string | null; review: FixtureReview | null }>;
  scenarios: Record<string, {
    mode?: 'reused' | 'partial';
    refuse?: Record<string, string>;
    /** A criterion the user asked in their own words, answered per candidate (an open question no named key covers). */
    extra_criterion?: { label: string; per_candidate: Record<string, { result: string; finding: string; evidence: unknown[]; confidence: string }> };
  }>;
}

const RUN_ID = '77777777-0000-4000-8000-000000000001';

function stored(candidateId: string, r: FixtureReview, extra?: NonNullable<FixtureFile['scenarios'][string]['extra_criterion']>): StoredReview {
  return {
    id: `88888888-0000-4000-8000-${candidateId.slice(-12)}`,
    candidateId,
    sessionId: `5e5e5e5e-0000-4000-8000-${candidateId.slice(-12)}`,
    assessmentId: `99999999-0000-4000-8000-${candidateId.slice(-12)}`,
    assessmentRevision: 1,
    packetSha256: '0'.repeat(64),
    packetVersion: 1,
    reviewerPromptSha256: '1'.repeat(64),
    verdict: r.verdict,
    scorerRecommendation: r.scorer_recommendation,
    agreement: r.agreement,
    confidence: r.confidence,
    confidenceBasis: r.confidence_basis,
    metrics: r.metrics,
    summary: r.summary,
    quotesDropped: r.quotes_dropped,
    injectionSeen: r.injection_seen,
    createdAt: '2026-12-19T10:00:00.000Z',
    criteria: [
      ...r.criteria.map((c) => ({ ...c })),
      ...(extra?.per_candidate[candidateId] ? [{ key: criterionKeyFor(extra.label), label: extra.label, ...extra.per_candidate[candidateId]! }] : []),
    ],
  };
}

export function fixtureReviewService(dir: URL, scenarioName?: string): Pick<ReviewService, 'start' | 'results'> {
  const file = JSON.parse(readFileSync(new URL('reviews.json', dir), 'utf8')) as FixtureFile;
  const scenario = (scenarioName ? file.scenarios[scenarioName] : undefined) ?? {};
  const refusalOf = (id: string): string | null => scenario.refuse?.[id] ?? file.candidates[id]?.refusal ?? (file.candidates[id] ? null : 'no_screening');
  const reviewOf = (id: string): FixtureReview | null => file.candidates[id]?.review ?? null;
  const known = Object.keys(file.candidates);

  return {
    async start(input): Promise<ReviewStartResult> {
      const candidates = [...new Set(input.candidateIds)].map((id) => {
        if (!input.visible.has(id)) return { candidateId: id, state: 'refused' as const, code: 'not_visible' as const };
        const refusal = refusalOf(id);
        if (refusal) return { candidateId: id, state: 'refused' as const, code: refusal as 'no_screening' };
        return { candidateId: id, state: scenario.mode === 'reused' && reviewOf(id) ? ('reused' as const) : ('queued' as const) };
      });
      const queued = candidates.filter((c) => c.state === 'queued').length;
      return { ok: true, runId: queued > 0 ? RUN_ID : null, candidates, queued, etaSeconds: queued * 70 };
    },
    async results(input): Promise<ReviewResultsAnswer | null> {
      if (input.runId && input.runId !== RUN_ID) return null;
      const ids = [...new Set(input.candidateIds ?? known.filter((id) => !refusalOf(id)))];
      let finished = 0;
      const items = ids.map((id) => {
        const refusal = refusalOf(id);
        const r = reviewOf(id);
        if (refusal === 'decision_blocked' || refusal === 'restricted') return { candidateId: id, state: 'withheld' as const, review: null, stale: false };
        if (!r) return { candidateId: id, state: input.runId ? ('failed' as const) : ('none' as const), review: null, stale: false };
        finished += 1;
        // "partial": only the first two reviews are finished, the rest are still being made.
        if (scenario.mode === 'partial' && finished > 2) return { candidateId: id, state: 'waiting' as const, review: null, stale: false };
        return { candidateId: id, state: 'done' as const, review: stored(id, r, scenario.extra_criterion), stale: false };
      });
      const count = (s: string) => items.filter((i) => i.state === s).length;
      const waiting = count('waiting');
      return { items, progress: { done: count('done'), waiting, failed: count('failed'), withheld: count('withheld') }, etaSeconds: waiting * 70, runStatus: waiting > 0 ? 'running' : 'done' };
    },
  };
}
