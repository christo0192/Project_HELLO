/**
 * Ask Hiku's own review (M047 S5): the reviewer job and the service behind `review.start` / `review.results`.
 *
 * ONE candidate per job, in the API's own job queue (lib/queue/, run by a queue runner the Hiku runtime owns,
 * so no Ashby code is touched). Everything the job needs is a dependency, so it is tested without a database,
 * a queue or a model.
 *
 * The job, in order:
 *   1. the switch (off: nothing happens) and the admission: Hiku halted, the sign-in expired, the allowance at
 *      its stop line or metered overage (the reading the chat engines use) defer the job; so does the day's
 *      review budget being spent;
 *   2. the facts that refuse a review (a gone, blocked or restricted candidate; no phone screening) BEFORE any
 *      model work;
 *   3. the reuse check (`decideReuse`): a review stored by an earlier run of this job, or by another user's
 *      question, makes this run a no-op, which is what makes a job interrupted by a restart safe to run again;
 *   4. the packet (packet.ts); a call that must be "cannot judge" is stored without a model call;
 *   5. the brain's `/v1/step` with the reviewer prompt as the system prompt and the packet as the input, no tools.
 *      A `busy` brain defers the job 30 s; a sign-in or allowance failure defers it longer;
 *   6. parse and assemble (schema.ts, assemble.ts); ONE retry of the step on a parse or assembly failure, then the
 *      run is marked failed and the job ends (no further charge);
 *   7. store (store.ts), with the cost, then count the cost on the run.
 */

import { allowanceReadingIsCurrent, allowanceStops } from '../budget.js';
import type { HikuConfig } from '../config.js';
import type { HikuModelDriver, HikuStepResult } from '../driver.js';
import type { HikuObservation, HikuRuntimeState } from '../store.js';
import { assembleCannotJudge, assembleReview, type AssembledReview } from './assemble.js';
import type { Criterion } from './criteria.js';
import { missingCriterionKeys, unionCriteria } from './criteria.js';
import type { LoadedCandidate, ReviewLoader, ReviewRefusal } from './load.js';
import { buildPacket, PACKET_VERSION, type BuiltPacket } from './packet.js';
import { parseReviewerOutput } from './schema.js';
import { criteriaOf, decideReuse, isReviewStale, type NewReview, type ReviewDb, type StoredReview } from './store.js';

/** The queue the reviewer jobs live in. */
export const REVIEW_QUEUE_NAME = 'hiku.review';
/** One review is attempted this many times by the queue (the in-job retry is separate). */
export const REVIEW_JOB_MAX_ATTEMPTS = 2;
/** What one review is expected to cost (design A2: 0.10 to 0.15 USD; the reserve keeps the day's budget honest). */
export const REVIEW_ESTIMATE_USD = 0.15;
/** Seconds a job waits when the brain is busy, and when the sign-in or the allowance stops it. */
export const REVIEW_BUSY_DEFER_S = 30;
export const REVIEW_BLOCKED_DEFER_S = 300;
export const REVIEW_BUDGET_DEFER_S = 900;
/** A run older than this with reviews still missing is reported as failed, not as waiting. */
export const REVIEW_RUN_GIVE_UP_MS = 30 * 60_000;
/** Typical seconds per review at concurrency 1 (design A2: 40 to 90 s). */
export const REVIEW_SECONDS_EACH = 70;

export interface ReviewJobPayload {
  runId: string;
  candidateId: string;
  /** The criteria this review carries: the union of what is stored and what was asked, fixed when the job was queued. */
  criteria: Criterion[];
  requestedBy: string;
  conversationId: string | null;
}

export type ReviewJobOutcome = { outcome: 'defer'; reasonCode: string; delaySeconds: number } | void;

/** The reason codes a queue runner accepts are an allowlist; this one is always valid. */
const DEFER_REASON = 'prerequisite_not_ready';

export interface ReviewServiceDeps {
  config: Pick<HikuConfig, 'reviews' | 'capabilities' | 'allowanceStopAt' | 'budgets'>;
  clock: () => number;
  loader: ReviewLoader;
  db: ReviewDb;
  /** The queue seam: `Queue.enqueue` shaped. Throws on a queue failure. */
  enqueue(payload: ReviewJobPayload, options: { dedupKey: string; maxAttempts: number }): Promise<unknown>;
  driver: HikuModelDriver;
  prompt: { text: string; sha: string };
  model: string;
  effort: string;
  /** The shared runtime row: the sign-in state and the allowance reading. */
  runtimeState: () => Promise<HikuRuntimeState>;
  /** Keep the shared allowance reading fresh from a step (the chat's own recordObservation). */
  observe?: (observation: HikuObservation) => Promise<void>;
  sleep?: (ms: number) => Promise<void>;
  log?: (event: string, fields?: { code?: string }) => void;
}

export type ReviewStartResult =
  | { ok: false; code: 'switched_off' | 'unavailable' | 'bad_criteria' }
  | {
      ok: true;
      runId: string | null;
      candidates: Array<{ candidateId: string; state: 'reused' | 'queued' | 'refused'; code?: ReviewStartRefusal }>;
      queued: number;
      etaSeconds: number;
    };

export type ReviewStartRefusal = ReviewRefusal | 'not_visible' | 'daily_budget' | 'too_many_criteria' | 'queue_failed';

export interface ReviewItem {
  candidateId: string;
  state: 'done' | 'waiting' | 'failed' | 'none' | 'withheld';
  review: StoredReview | null;
  /** True when the stored review no longer matches the candidate's latest call or the current reviewer. */
  stale: boolean;
}

export interface ReviewResultsAnswer {
  items: ReviewItem[];
  progress: { done: number; waiting: number; failed: number; withheld: number };
  etaSeconds: number;
  runStatus: string | null;
}

const IST_MS = 330 * 60_000;
/** The start of today's IST day, as an ISO instant. */
export function istDayStartIso(nowMs: number): string {
  const ist = nowMs + IST_MS;
  return new Date(ist - (((ist % 86_400_000) + 86_400_000) % 86_400_000) - IST_MS).toISOString();
}

/** Why the reviewer must wait right now, or null. Same facts and order as the chat's admission (budget.ts). */
export function reviewHold(config: Pick<HikuConfig, 'allowanceStopAt'>, runtime: HikuRuntimeState, nowMs: number): string | null {
  if (runtime.halted) return 'halted';
  if (runtime.loginState === 'expired') return 'login_expired';
  if (runtime.loginState === 'model_unavailable') return 'model_unavailable';
  if (runtime.loginState === 'limited') {
    const resets = runtime.allowanceResetsAt ? Date.parse(runtime.allowanceResetsAt) : Number.NaN;
    if (!(Number.isFinite(resets) && nowMs >= resets)) return 'usage_limit';
  }
  if (allowanceStops(config as HikuConfig, runtime, nowMs)) return 'allowance_stop';
  if (runtime.allowanceUsingOverage === true && allowanceReadingIsCurrent(runtime, nowMs)) return 'overage';
  return null;
}

const MODEL_MAY_HAVE_RUN: ReadonlySet<string> = new Set(['step_budget', 'timeout', 'isolation_breach', 'model_mismatch', 'bad_output', 'overloaded', 'cancelled', 'model_refused']);
/** Failures that say "not now" for every candidate, not "this one failed". */
const WAIT_CODES: ReadonlySet<string> = new Set(['login_expired', 'model_unavailable', 'usage_limit', 'overloaded']);

export class ReviewService {
  constructor(private readonly d: ReviewServiceDeps) {}

  private get on(): boolean {
    return this.d.config.capabilities.reviews === true;
  }

  // ── review.start ────────────────────────────────────────────────────

  /**
   * Decide each candidate: `reused` (a current, fresh review covers the criteria), `queued`, or `refused` with a
   * code. `visible` says which candidates the user may see (the caller checked each through the route the
   * transcript tool uses). Candidates beyond today's remaining budget are refused `daily_budget`, not queued.
   */
  async start(input: { userId: string; conversationId: string | null; candidateIds: readonly string[]; criteria: readonly Criterion[]; visible: ReadonlySet<string> }): Promise<ReviewStartResult> {
    if (!this.on) return { ok: false, code: 'switched_off' };
    const now = this.d.clock();
    const hold = reviewHold(this.d.config, await this.d.runtimeState(), now);
    if (hold) return { ok: false, code: 'unavailable' };

    const ids = [...new Set(input.candidateIds.map((id) => id.toLowerCase()))];
    const asked = input.criteria;
    const askedKeys = asked.map((c) => c.key);
    const visibleIds = ids.filter((id) => input.visible.has(id));
    const pre = visibleIds.length > 0 ? await this.d.loader.precheck(visibleIds) : new Map();
    const current = visibleIds.length > 0 ? await this.d.db.current(visibleIds) : new Map<string, StoredReview>();
    const spent = await this.d.db.spendSince(istDayStartIso(now));
    let reserved = 0;
    const room = (): boolean => spent + reserved + REVIEW_ESTIMATE_USD <= this.d.config.reviews.dailyUsd + 1e-9;

    const plan: Array<{ candidateId: string; state: 'reused' | 'queued' | 'refused'; code?: ReviewStartRefusal; criteria?: Criterion[] }> = [];
    for (const id of ids) {
      if (!input.visible.has(id)) { plan.push({ candidateId: id, state: 'refused', code: 'not_visible' }); continue; }
      const p = pre.get(id);
      if (!p || p.code) { plan.push({ candidateId: id, state: 'refused', code: p?.code ?? 'not_found' }); continue; }
      const cur = current.get(id) ?? null;
      const decision = decideReuse({
        current: cur,
        viewStale: cur ? isReviewStale(cur, p.latestAssessmentId, now) : false,
        currentReviewerPromptSha256: this.d.prompt.sha,
        currentPacketVersion: PACKET_VERSION,
        askedCriterionKeys: askedKeys,
      });
      if (decision.action === 'reuse') { plan.push({ candidateId: id, state: 'reused' }); continue; }
      // A re-review replaces the current one, so it carries every criterion already stored plus these.
      const union = unionCriteria(cur ? criteriaOf(cur) : [], asked);
      if (!union.ok) { plan.push({ candidateId: id, state: 'refused', code: 'too_many_criteria' }); continue; }
      if (!room()) { plan.push({ candidateId: id, state: 'refused', code: 'daily_budget' }); continue; }
      reserved += REVIEW_ESTIMATE_USD;
      plan.push({ candidateId: id, state: 'queued', criteria: union.criteria });
    }

    const toQueue = plan.filter((p) => p.state === 'queued');
    let runId: string | null = null;
    if (toQueue.length > 0) {
      runId = await this.d.db.createRun({ requestedBy: input.userId, conversationId: input.conversationId, candidateCount: toQueue.length, criteria: asked });
      for (const item of toQueue) {
        try {
          await this.d.enqueue(
            { runId, candidateId: item.candidateId, criteria: item.criteria!, requestedBy: input.userId, conversationId: input.conversationId },
            { dedupKey: `hiku-review:${runId}:${item.candidateId}`, maxAttempts: REVIEW_JOB_MAX_ATTEMPTS },
          );
        } catch {
          item.state = 'refused';
          item.code = 'queue_failed';
        }
      }
    }
    const queued = plan.filter((p) => p.state === 'queued').length;
    return {
      ok: true,
      runId: queued > 0 ? runId : null,
      candidates: plan.map((p) => ({ candidateId: p.candidateId, state: p.state, ...(p.code ? { code: p.code } : {}) })),
      queued,
      etaSeconds: Math.ceil((queued * REVIEW_SECONDS_EACH) / Math.max(1, this.d.config.reviews.concurrency)),
    };
  }

  // ── review.results ──────────────────────────────────────────────────

  /** The stored reviews finished so far for a run or for some candidates; waits at most `waitSeconds` for the rest. */
  async results(input: { runId?: string; candidateIds?: readonly string[]; waitSeconds: number; requestedBy?: string }): Promise<ReviewResultsAnswer | null> {
    const sleep = this.d.sleep ?? ((ms: number) => new Promise<void>((r) => setTimeout(r, ms)));
    const deadline = this.d.clock() + Math.min(15, Math.max(0, input.waitSeconds)) * 1000;
    for (;;) {
      const answer = await this.snapshot(input);
      if (!answer) return null;
      if (answer.progress.waiting === 0 || this.d.clock() >= deadline) return answer;
      await sleep(Math.min(1_000, Math.max(50, deadline - this.d.clock())));
    }
  }

  private async snapshot(input: { runId?: string; candidateIds?: readonly string[]; requestedBy?: string }): Promise<ReviewResultsAnswer | null> {
    const now = this.d.clock();
    const run = input.runId ? await this.d.db.getRun(input.runId) : null;
    if (input.runId && (!run || (input.requestedBy !== undefined && run.requestedBy !== input.requestedBy))) return null;
    // With a run: only what that run made counts. Without one: each candidate's current review.
    const made = new Map<string, StoredReview>();
    if (run) for (const r of await this.d.db.ofRun(run.id)) made.set(r.candidateId, r);
    const wanted = [...new Set((input.candidateIds ?? [...made.keys()]).map((i) => i.toLowerCase()))];
    const found = run ? made : await this.d.db.current(wanted);
    const started = run ? Date.parse(run.createdAt) : null;
    // One candidate's failure marks the run `failed`, but the others may still be queued: only a cancelled run or
    // the time limit turns a candidate that is not stored yet into `failed`.
    const gaveUp = run !== null && (run.status === 'cancelled' || (started !== null && now - started > REVIEW_RUN_GIVE_UP_MS));
    const latest = found.size > 0 ? await this.d.loader.precheck([...found.keys()]) : new Map();
    const items: ReviewItem[] = wanted.map((id) => {
      const r = found.get(id) ?? null;
      const pc = latest.get(id)?.code;
      // An appeal, a restriction or an erasure request: the review is not read out (as the read view leaves it out).
      if (r && (pc === 'decision_blocked' || pc === 'restricted' || pc === 'not_found')) return { candidateId: id, state: 'withheld', review: null, stale: false };
      if (r) {
        const stale = isReviewStale(r, latest.get(id)?.latestAssessmentId ?? null, now) || r.reviewerPromptSha256 !== this.d.prompt.sha || r.packetVersion !== PACKET_VERSION;
        return { candidateId: id, state: 'done', review: r, stale };
      }
      return { candidateId: id, state: !run ? 'none' : gaveUp ? 'failed' : 'waiting', review: null, stale: false };
    });
    // Reviews of a run asked for by run id alone that have not been stored yet are not in the list: count them.
    const unseen = run && !input.candidateIds ? Math.max(0, run.candidateCount - made.size) : 0;
    const progress = {
      done: items.filter((i) => i.state === 'done').length,
      withheld: items.filter((i) => i.state === 'withheld').length,
      waiting: items.filter((i) => i.state === 'waiting').length + (gaveUp ? 0 : unseen),
      failed: items.filter((i) => i.state === 'failed').length + (gaveUp ? unseen : 0),
    };
    return {
      items,
      progress,
      etaSeconds: Math.ceil((progress.waiting * REVIEW_SECONDS_EACH) / Math.max(1, this.d.config.reviews.concurrency)),
      runStatus: run?.status ?? null,
    };
  }

  // ── the job ────────────────────────────────────────────────────────

  private defer(reason: string, seconds: number): ReviewJobOutcome {
    this.d.log?.('review_job_deferred', { code: reason });
    return { outcome: 'defer', reasonCode: DEFER_REASON, delaySeconds: seconds };
  }

  /** The queue handler for one `hiku.review` job. Throws only for a failure the queue should retry. */
  async handle(payload: ReviewJobPayload): Promise<ReviewJobOutcome> {
    const d = this.d;
    if (!this.on) return;
    const now = d.clock();
    const hold = reviewHold(d.config, await d.runtimeState(), now);
    if (hold) return this.defer(hold, REVIEW_BLOCKED_DEFER_S);
    const spent = await d.db.spendSince(istDayStartIso(now));
    if (spent + REVIEW_ESTIMATE_USD > d.config.reviews.dailyUsd + 1e-9) return this.defer('daily_budget', REVIEW_BUDGET_DEFER_S);

    const loaded = await d.loader.load(payload.candidateId);
    if (!loaded.ok) {
      // Blocked, restricted, gone or no phone screening now: nothing is reviewed and the run says so.
      await d.db.setRunStatus(payload.runId, 'failed');
      d.log?.('review_job_refused', { code: loaded.code });
      return;
    }
    // Restart-safe: a review of this very call that already covers the criteria makes this job a no-op.
    const cur = (await d.db.current([payload.candidateId])).get(payload.candidateId) ?? null;
    const decision = decideReuse({
      current: cur,
      viewStale: cur ? isReviewStale(cur, loaded.latestAssessmentId, now) : false,
      currentReviewerPromptSha256: d.prompt.sha,
      currentPacketVersion: PACKET_VERSION,
      askedCriterionKeys: payload.criteria.map((c) => c.key),
    });
    if (decision.action === 'reuse') {
      await this.finishRun(payload.runId);
      return;
    }

    const packet = buildPacket({ ...loaded.input, criteria: payload.criteria });
    if (!packet.ok) {
      await d.db.setRunStatus(payload.runId, 'failed');
      d.log?.('review_job_bad_packet', { code: packet.code });
      return;
    }
    await d.db.setRunStatus(payload.runId, 'running').catch(() => undefined);

    // A call that must be "cannot judge" needs no model.
    const early = assembleCannotJudge(packet, payload.criteria);
    if (early) {
      await this.storeAndCount(payload, loaded, packet, early.review, 0);
      return;
    }

    let cost = 0;
    for (let attempt = 0; attempt < 2; attempt += 1) {
      const step = await d.driver.step({
        system: d.prompt.text,
        transcript: packet.text,
        signal: new AbortController().signal,
        requestId: `rv-${payload.runId.slice(0, 8)}-${payload.candidateId.slice(0, 8)}-${attempt}`.replace(/[^A-Za-z0-9_-]/g, '-').slice(0, 64),
      });
      cost += this.chargeFor(step);
      await this.observe(step);
      if (!step.ok) {
        if (step.code === 'busy') { await this.count(payload.runId, cost); return this.defer('busy', REVIEW_BUSY_DEFER_S); }
        if (WAIT_CODES.has(step.code)) { await this.count(payload.runId, cost); return this.defer(step.code, REVIEW_BLOCKED_DEFER_S); }
        d.log?.('review_step_failed', { code: step.code });
        continue;
      }
      const parsed = parseReviewerOutput(step.text);
      if (!parsed.ok) { d.log?.('review_parse_failed', { code: parsed.code }); continue; }
      const assembled = assembleReview(packet, parsed.value, payload.criteria);
      if (!assembled.ok) { d.log?.('review_assemble_failed', { code: assembled.code }); continue; }
      await this.storeAndCount(payload, loaded, packet, assembled.review, cost);
      return;
    }
    // Two tries gave nothing usable: the run says so, the cost is counted, nothing more is spent.
    await this.count(payload.runId, cost);
    await d.db.setRunStatus(payload.runId, 'failed');
  }

  private chargeFor(step: HikuStepResult): number {
    const cap = this.d.config.budgets.stepMaxUsd;
    if (step.ok) return step.cost_usd !== null && Number.isFinite(step.cost_usd) && step.cost_usd >= 0 ? Math.min(step.cost_usd, cap) : cap;
    // R32: a failed step is charged the cap when the model may have run, nothing when it never got there.
    if (typeof step.cost_usd === 'number' && Number.isFinite(step.cost_usd) && step.cost_usd >= 0) return Math.min(step.cost_usd, cap);
    return MODEL_MAY_HAVE_RUN.has(step.code) ? cap : 0;
  }

  private async observe(step: HikuStepResult): Promise<void> {
    if (!this.d.observe || !step.ok || !step.rate_limit) return;
    const r = step.rate_limit;
    await this.d.observe({ utilization: r.utilization, type: r.type, resetsAt: r.resets_at, usingOverage: r.is_using_overage, overageStatus: r.overage_status, credentialExpiresAt: step.credential_expires_at, observedAt: new Date(this.d.clock()).toISOString() }).catch(() => undefined);
  }

  private async count(runId: string, usd: number): Promise<void> {
    if (usd > 0) await this.d.db.addRunCost(runId, usd).catch(() => this.d.log?.('review_cost_not_counted'));
  }

  private async finishRun(runId: string): Promise<void> {
    const run = await this.d.db.getRun(runId);
    if (!run) return;
    const made = await this.d.db.ofRun(runId);
    if (made.length >= run.candidateCount && run.status !== 'failed') await this.d.db.setRunStatus(runId, 'done').catch(() => undefined);
  }

  private async storeAndCount(payload: ReviewJobPayload, loaded: LoadedCandidate, packet: BuiltPacket, a: AssembledReview, cost: number): Promise<void> {
    const d = this.d;
    const review: NewReview = {
      candidateId: payload.candidateId,
      sessionId: loaded.sessionId,
      assessmentId: loaded.assessmentId,
      assessmentRevision: loaded.assessmentRevision,
      scorecardVersionId: loaded.scorecardVersionId,
      roleId: loaded.roleId,
      jobMappingId: null,
      packetSha256: packet.sha256,
      packetVersion: packet.version,
      reviewerPromptSha256: d.prompt.sha,
      model: d.model,
      effort: d.effort,
      verdict: a.verdict,
      scorerRecommendation: a.scorerRecommendation,
      agreement: a.agreement,
      confidence: a.confidence,
      confidenceBasis: a.confidenceBasis,
      metrics: a.metrics,
      criteriaSeen: a.criteriaSeen,
      summary: a.summary,
      quotesDropped: a.quotesDropped,
      injectionSeen: a.injectionSeen,
      blind: true,
      requestedBy: payload.requestedBy,
      conversationId: payload.conversationId,
      runId: payload.runId,
      costUsd: Math.round(cost * 1e6) / 1e6,
    };
    const stored = await d.db.store(review, a.criteria);
    await this.count(payload.runId, cost);
    if (stored.ok) { await this.finishRun(payload.runId); return; }
    d.log?.('review_store_refused', { code: stored.code });
    if (stored.code === 'erasure_or_restriction_open' || stored.code === 'candidate_gone') {
      // Nothing is stored for an erased or restricted candidate, and that is the right ending.
      await d.db.setRunStatus(payload.runId, 'failed').catch(() => undefined);
      return;
    }
    throw new Error('review_store_failed');
  }
}

/** The criteria of a job payload read back from the queue, or null when it is not one. */
export function asReviewPayload(value: unknown): ReviewJobPayload | null {
  if (!value || typeof value !== 'object') return null;
  const p = value as Record<string, unknown>;
  const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
  if (typeof p.runId !== 'string' || !uuid.test(p.runId) || typeof p.candidateId !== 'string' || !uuid.test(p.candidateId) || typeof p.requestedBy !== 'string') return null;
  if (!Array.isArray(p.criteria) || p.criteria.length > 16) return null;
  const criteria: Criterion[] = [];
  for (const c of p.criteria) {
    const o = c && typeof c === 'object' ? (c as Record<string, unknown>) : null;
    if (!o || typeof o.key !== 'string' || typeof o.label !== 'string') return null;
    criteria.push({ key: o.key, label: o.label });
  }
  return { runId: p.runId, candidateId: p.candidateId, criteria, requestedBy: p.requestedBy, conversationId: typeof p.conversationId === 'string' ? p.conversationId : null };
}

export { missingCriterionKeys };
