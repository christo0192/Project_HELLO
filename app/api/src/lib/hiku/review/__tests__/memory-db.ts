/**
 * Test doubles for the reviewer job: an in-memory review database (it applies the same argument checks as the real
 * store, supersedes like the database function, and can refuse like it), a scripted loader and a scripted driver.
 * Invented data only. Not a test file.
 */

import { vi } from 'vitest';
import type { HikuModelDriver, HikuStepInput, HikuStepResult } from '../../driver.js';
import { readHikuConfig, type HikuConfig } from '../../config.js';
import { sha256Hex } from '../../canonical.js';
import type { LoadResult, ReviewLoader, ReviewPrecheck, ReviewRefusal } from '../load.js';
import { reviewArguments, type NewReview, type NewReviewCriterion, type ReviewDb, type ReviewRun, type RunStatus, type StoreResult, type StoredReview } from '../store.js';
import { baseInput, goodOutput } from './fixtures.js';

export const uuid = (n: number): string => `00000000-0000-4000-8000-${String(n).padStart(12, '0')}`;
export const PROMPT = { text: 'You are the reviewer.\n', sha: sha256Hex('You are the reviewer.\n') };
export const NOW = Date.parse('2026-12-19T10:00:00.000Z');

export function reviewConfig(env: Record<string, string> = {}): HikuConfig {
  return readHikuConfig({ HIKU_ENABLED: 'true', HIKU_PILOT_USER_IDS: '*', HIKU_REVIEWS_ENABLED: 'true', HIKU_ENGINE: 'continuous', ...env }).config;
}

export class MemoryReviewDb implements ReviewDb {
  readonly current_ = new Map<string, StoredReview>();
  readonly history: NewReview[] = [];
  readonly runs = new Map<string, ReviewRun & { reviews: string[] }>();
  readonly runOf = new Map<string, string>();
  storeRefusal: StoreResult | null = null;
  spend = 0;
  private seq = 100;

  async current(ids: readonly string[]): Promise<Map<string, StoredReview>> {
    return new Map(ids.flatMap((id) => (this.current_.has(id) ? [[id, this.current_.get(id)!] as const] : [])));
  }
  async ofRun(runId: string): Promise<StoredReview[]> {
    return [...this.current_.values()].filter((r) => this.runOf.get(r.id) === runId);
  }
  async store(review: NewReview, criteria: readonly NewReviewCriterion[]): Promise<StoreResult> {
    if (this.storeRefusal) return this.storeRefusal;
    const args = reviewArguments(review, criteria);
    if (!args) return { ok: false, code: 'bad_arguments' };
    this.seq += 1;
    const id = uuid(this.seq);
    this.history.push(review);
    this.current_.set(review.candidateId, {
      id, candidateId: review.candidateId, sessionId: review.sessionId, assessmentId: review.assessmentId, assessmentRevision: review.assessmentRevision,
      packetSha256: review.packetSha256, packetVersion: review.packetVersion, reviewerPromptSha256: review.reviewerPromptSha256, verdict: review.verdict,
      scorerRecommendation: review.scorerRecommendation, agreement: review.agreement, confidence: review.confidence, confidenceBasis: review.confidenceBasis,
      metrics: review.metrics, summary: review.summary, quotesDropped: review.quotesDropped, injectionSeen: review.injectionSeen, createdAt: new Date(NOW).toISOString(),
      criteria: criteria.map((c) => ({ key: c.key, label: c.label, result: c.result, finding: c.finding, evidence: c.evidence, confidence: c.confidence })),
    });
    if (review.runId) this.runOf.set(id, review.runId);
    return { ok: true, id, trimmed: args.trimmed };
  }
  async createRun(input: { requestedBy: string; conversationId: string | null; candidateCount: number; criteria: readonly { key: string; label: string }[] }): Promise<string> {
    this.seq += 1;
    const id = uuid(this.seq);
    this.runs.set(id, { id, requestedBy: input.requestedBy, conversationId: input.conversationId, candidateCount: input.candidateCount, criteria: [...input.criteria], status: 'queued', costUsd: 0, createdAt: new Date(NOW).toISOString(), reviews: [] });
    return id;
  }
  async getRun(id: string): Promise<ReviewRun | null> {
    return this.runs.get(id) ?? null;
  }
  async setRunStatus(id: string, status: RunStatus): Promise<void> {
    const r = this.runs.get(id);
    if (r) r.status = status;
  }
  async addRunCost(id: string, usd: number): Promise<void> {
    const r = this.runs.get(id);
    if (r) r.costUsd = Math.round((r.costUsd + usd) * 1e6) / 1e6;
  }
  async spendSince(): Promise<number> {
    return this.spend + [...this.runs.values()].reduce((n, r) => n + r.costUsd, 0);
  }
}

/** A loader over invented candidates: `refusals` by id, everything else loads the fixture call. */
export class FakeLoader implements ReviewLoader {
  refusals = new Map<string, ReviewRefusal>();
  latest = new Map<string, string>();
  loads = 0;
  async precheck(ids: readonly string[]): Promise<Map<string, ReviewPrecheck>> {
    return new Map(ids.map((id) => [id, { code: this.refusals.get(id) ?? null, latestAssessmentId: this.latest.get(id) ?? uuid(3) }]));
  }
  async load(candidateId: string): Promise<LoadResult> {
    this.loads += 1;
    const code = this.refusals.get(candidateId);
    if (code) return { ok: false, code };
    const { criteria: _criteria, ...input } = baseInput();
    void _criteria;
    return { ok: true, candidateId, sessionId: uuid(2), assessmentId: this.latest.get(candidateId) ?? uuid(3), latestAssessmentId: this.latest.get(candidateId) ?? uuid(3), assessmentRevision: 1, scorecardVersionId: null, roleId: null, input };
  }
}

export type ScriptedReply = HikuStepResult | string | ((input: HikuStepInput) => HikuStepResult | string);

/** A driver that answers each step from a script (a string is a successful reply costing 0.1 USD). */
export class ScriptedStepDriver implements HikuModelDriver {
  readonly name = 'scripted-review';
  readonly calls: HikuStepInput[] = [];
  constructor(private readonly replies: ScriptedReply[] = []) {}
  push(...r: ScriptedReply[]): void {
    this.replies.push(...r);
  }
  async step(input: HikuStepInput): Promise<HikuStepResult> {
    this.calls.push(input);
    let r = this.replies.shift() ?? JSON.stringify(goodOutput());
    if (typeof r === 'function') r = r(input);
    if (typeof r !== 'string') return r;
    return { ok: true, text: r, model_reported: 'claude-opus-5-5', usage: { input_tokens: 1, output_tokens: 1, cache_read_input_tokens: 0, cache_creation_input_tokens: 0, thinking_tokens: 0 }, cost_usd: 0.1, duration_ms: 5, rate_limit: null, safety_stops: null, effort_requested: 'medium', credential_expires_at: null };
  }
}

export const failure = (code: string, cost: number | null = null): HikuStepResult => ({ ok: false, code: code as never, detail: code, ...(cost !== null ? { cost_usd: cost } : {}) });
export const spy = (): ReturnType<typeof vi.fn> => vi.fn();
