import { describe, expect, it, vi } from 'vitest';
import type { HikuRuntimeState } from '../../store.js';
import { DEFAULT_RUNTIME_STATE } from '../../store.js';
import { asReviewPayload, istDayStartIso, REVIEW_BUSY_DEFER_S, REVIEW_ESTIMATE_USD, REVIEW_QUEUE_NAME, ReviewService, reviewHold, type ReviewJobPayload } from '../job.js';
import { PACKET_VERSION } from '../packet.js';
import { goodOutput } from './fixtures.js';
import { failure, FakeLoader, MemoryReviewDb, NOW, PROMPT, reviewConfig, ScriptedStepDriver, uuid } from './memory-db.js';

const CRITERIA = [{ key: 'notice_ready_to_join', label: 'Ready to join (notice period)' }, { key: 'night_shift_ok', label: 'Okay with night shifts' }];

function build(over: { env?: Record<string, string>; runtime?: Partial<HikuRuntimeState> } = {}) {
  const config = reviewConfig(over.env);
  const db = new MemoryReviewDb();
  const loader = new FakeLoader();
  const driver = new ScriptedStepDriver();
  const queued: Array<{ payload: ReviewJobPayload; dedupKey: string; maxAttempts: number }> = [];
  const runtime = { ...DEFAULT_RUNTIME_STATE, ...over.runtime };
  const observe = vi.fn(async () => undefined);
  const service = new ReviewService({
    config, clock: () => NOW, loader, db, driver, prompt: PROMPT, model: 'claude-opus-5-5', effort: 'medium',
    enqueue: async (payload, o) => { queued.push({ payload, dedupKey: o.dedupKey, maxAttempts: o.maxAttempts }); },
    runtimeState: async () => runtime, observe, sleep: async () => undefined, log: vi.fn(),
  });
  const start = (ids: number[], visible = ids, criteria = CRITERIA) =>
    service.start({ userId: uuid(900), conversationId: uuid(901), candidateIds: ids.map(uuid), criteria, visible: new Set(visible.map(uuid)) });
  const job = (n: number, runId: string): ReviewJobPayload => ({ runId, candidateId: uuid(n), criteria: CRITERIA, requestedBy: uuid(900), conversationId: uuid(901) });
  return { service, db, loader, driver, queued, start, job, config, runtime, observe };
}

describe('review.start: reused, queued or refused, per candidate', () => {
  it('queues each candidate as its own job with a dedup key, and answers an estimate', async () => {
    const t = build();
    const r = await t.start([11, 12]);
    expect(r).toMatchObject({ ok: true, queued: 2, etaSeconds: 140 });
    if (!r.ok) return;
    expect(r.candidates).toEqual([{ candidateId: uuid(11), state: 'queued' }, { candidateId: uuid(12), state: 'queued' }]);
    expect(t.queued).toHaveLength(2);
    expect(t.queued[0]).toMatchObject({ dedupKey: `hiku-review:${r.runId}:${uuid(11)}`, maxAttempts: 2, payload: { candidateId: uuid(11), runId: r.runId, criteria: CRITERIA } });
    expect([...t.db.runs.values()][0]).toMatchObject({ candidateCount: 2, status: 'queued', requestedBy: uuid(900) });
  });

  it('a candidate the user may not see is refused not_visible and never read or queued', async () => {
    const t = build();
    const r = await t.start([11, 12], [11]);
    if (!r.ok) throw new Error('start');
    expect(r.candidates).toEqual([{ candidateId: uuid(11), state: 'queued' }, { candidateId: uuid(12), state: 'refused', code: 'not_visible' }]);
    expect(t.queued.map((q) => q.payload.candidateId)).toEqual([uuid(11)]);
  });

  it('refuses decision_blocked, restricted, no_screening, not_phone and not_found without queueing', async () => {
    const t = build();
    t.loader.refusals.set(uuid(11), 'decision_blocked').set(uuid(12), 'restricted').set(uuid(13), 'no_screening').set(uuid(14), 'not_phone').set(uuid(15), 'not_found');
    const r = await t.start([11, 12, 13, 14, 15]);
    if (!r.ok) throw new Error('start');
    expect(r.candidates.map((c) => [c.state, c.code])).toEqual([['refused', 'decision_blocked'], ['refused', 'restricted'], ['refused', 'no_screening'], ['refused', 'not_phone'], ['refused', 'not_found']]);
    expect(r).toMatchObject({ queued: 0, runId: null });
    expect(t.queued).toHaveLength(0);
    expect(t.db.runs.size).toBe(0);
  });

  it('beyond the day\'s review budget candidates are refused daily_budget, not queued', async () => {
    const t = build({ env: { HIKU_REVIEW_DAILY_USD: '0.5' } });
    t.db.spend = 0.1;
    const r = await t.start([11, 12, 13, 14, 15]);
    if (!r.ok) throw new Error('start');
    // 0.5 - 0.1 = 0.4: two reviews at 0.15 fit (0.30), a third (0.45) does not.
    expect(r.candidates.map((c) => c.state)).toEqual(['queued', 'queued', 'refused', 'refused', 'refused']);
    expect(r.candidates[2]!.code).toBe('daily_budget');
    expect(t.queued).toHaveLength(2);
    expect(REVIEW_ESTIMATE_USD).toBe(0.15);
  });

  it('reuses a fresh stored review that covers the criteria; a missing criterion or a changed prompt queues a new one with the UNION of criteria', async () => {
    const t = build();
    await t.service.handle(await queuedJob(t, 11));
    expect(t.db.current_.size).toBe(1);
    const again = await t.start([11]);
    if (!again.ok) throw new Error('start');
    expect(again.candidates).toEqual([{ candidateId: uuid(11), state: 'reused' }]);
    expect(t.queued).toHaveLength(1);

    const more = await t.start([11], [11], [{ key: 'domain_relevance', label: 'Relevant domain experience' }]);
    if (!more.ok) throw new Error('start');
    expect(more.candidates[0]!.state).toBe('queued');
    expect(t.queued[1]!.payload.criteria.map((c) => c.key)).toEqual(['notice_ready_to_join', 'night_shift_ok', 'domain_relevance']);

    // A newer assessment makes the stored review stale.
    t.loader.latest.set(uuid(11), uuid(77));
    const stale = await t.start([11]);
    if (!stale.ok) throw new Error('start');
    expect(stale.candidates[0]!.state).toBe('queued');
  });

  it('the switch off, or Hiku held (halted, allowance at the stop line), starts nothing', async () => {
    expect(await build({ env: { HIKU_REVIEWS_ENABLED: 'false' } }).start([11])).toEqual({ ok: false, code: 'switched_off' });
    expect(await build({ runtime: { halted: true } }).start([11])).toEqual({ ok: false, code: 'unavailable' });
    expect(await build({ runtime: { allowanceUtilization: 0.97 } }).start([11])).toEqual({ ok: false, code: 'unavailable' });
  });

  it('a queue failure for one candidate refuses that one only', async () => {
    const t = build();
    let n = 0;
    (t.service as unknown as { d: { enqueue: unknown } }).d.enqueue = async () => { n += 1; if (n === 1) throw new Error('queue down'); };
    const r = await t.start([11, 12]);
    if (!r.ok) throw new Error('start');
    expect(r.candidates.map((c) => c.code ?? c.state)).toEqual(['queue_failed', 'queued']);
  });
});

async function queuedJob(t: ReturnType<typeof build>, n: number): Promise<ReviewJobPayload> {
  const r = await t.start([n]);
  if (!r.ok || !r.runId) throw new Error('not queued');
  return t.job(n, r.runId);
}

describe('the reviewer job', () => {
  it('stores one review with the run, the cost, the hashes and the criteria, counts the cost on the run and finishes it', async () => {
    const t = build();
    const payload = await queuedJob(t, 11);
    await t.service.handle(payload);
    expect(t.driver.calls).toHaveLength(1);
    expect(t.driver.calls[0]!.system).toBe(PROMPT.text);
    expect(t.driver.calls[0]!.transcript).toContain('== TRANSCRIPT');
    expect(t.driver.calls[0]!.requestId).toMatch(/^[A-Za-z0-9_-]{1,64}$/);
    expect(t.db.history).toHaveLength(1);
    expect(t.db.history[0]).toMatchObject({ candidateId: uuid(11), runId: payload.runId, requestedBy: uuid(900), conversationId: uuid(901), costUsd: 0.1, model: 'claude-opus-5-5', effort: 'medium', packetVersion: PACKET_VERSION, reviewerPromptSha256: PROMPT.sha, blind: true, verdict: 'borderline', agreement: 'agrees' });
    expect(t.db.runs.get(payload.runId)).toMatchObject({ status: 'done', costUsd: 0.1 });
    expect(t.db.current_.get(uuid(11))!.criteria.map((c) => c.key)).toEqual(['notice_ready_to_join', 'night_shift_ok']);
  });

  it('refuses a blocked or restricted candidate BEFORE any model work, and says so on the run', async () => {
    for (const code of ['decision_blocked', 'restricted', 'no_screening', 'not_phone'] as const) {
      const t = build();
      const payload = await queuedJob(t, 11);
      t.loader.refusals.set(uuid(11), code);
      await t.service.handle(payload);
      expect(t.driver.calls, code).toHaveLength(0);
      expect(t.db.history, code).toHaveLength(0);
      expect(t.db.runs.get(payload.runId)!.status, code).toBe('failed');
    }
  });

  it('is restart-safe: running the same job again after it stored is a no-op (no second model call, one review)', async () => {
    const t = build();
    const payload = await queuedJob(t, 11);
    await t.service.handle(payload);
    await t.service.handle(payload);
    expect(t.driver.calls).toHaveLength(1);
    expect(t.db.history).toHaveLength(1);
    expect(t.db.runs.get(payload.runId)).toMatchObject({ status: 'done', costUsd: 0.1 });
  });

  it('retries ONCE when the reply cannot be parsed, then stores', async () => {
    const t = build();
    t.driver.push('this is not json', JSON.stringify(goodOutput()));
    const payload = await queuedJob(t, 11);
    await t.service.handle(payload);
    expect(t.driver.calls).toHaveLength(2);
    expect(t.db.history).toHaveLength(1);
    expect(t.db.history[0]!.costUsd).toBe(0.2);
    expect(t.db.runs.get(payload.runId)!.costUsd).toBe(0.2);
  });

  it('retries once when assembly fails (a metric key the packet did not hold), then marks the run failed and stops charging', async () => {
    const t = build();
    const bad = goodOutput();
    bad.metrics.push({ key: 'invented_metric', level: 3, finding: 'x', evidence: [] });
    t.driver.push(JSON.stringify(bad), JSON.stringify(bad), JSON.stringify(goodOutput()));
    const payload = await queuedJob(t, 11);
    await t.service.handle(payload);
    expect(t.driver.calls).toHaveLength(2);
    expect(t.db.history).toHaveLength(0);
    expect(t.db.runs.get(payload.runId)).toMatchObject({ status: 'failed', costUsd: 0.2 });
  });

  it('a failed step is charged by the R32 rule (the cap when the model may have run, nothing when it never did)', async () => {
    const t = build();
    t.driver.push(failure('timeout'), failure('spawn_failed'));
    const payload = await queuedJob(t, 11);
    await t.service.handle(payload);
    expect(t.db.runs.get(payload.runId)).toMatchObject({ status: 'failed', costUsd: t.config.budgets.stepMaxUsd });
  });

  it('a busy brain defers the job 30 seconds, stores nothing, and charges nothing', async () => {
    const t = build();
    t.driver.push(failure('busy'));
    const payload = await queuedJob(t, 11);
    expect(await t.service.handle(payload)).toEqual({ outcome: 'defer', reasonCode: 'prerequisite_not_ready', delaySeconds: REVIEW_BUSY_DEFER_S });
    expect(t.db.history).toHaveLength(0);
    expect(t.db.runs.get(payload.runId)!.costUsd).toBe(0);
  });

  it('an expired sign-in or a usage limit defers the job longer', async () => {
    const t = build();
    t.driver.push(failure('login_expired'));
    const out = await t.service.handle(await queuedJob(t, 11));
    expect(out).toMatchObject({ outcome: 'defer', delaySeconds: 300 });
  });

  it('defers without any model call when Hiku is held or the day\'s review budget is spent', async () => {
    const held = build({ runtime: { loginState: 'expired' } });
    const out = await held.service.handle({ runId: uuid(5), candidateId: uuid(11), criteria: CRITERIA, requestedBy: uuid(900), conversationId: null });
    expect(out).toMatchObject({ outcome: 'defer' });
    expect(held.driver.calls).toHaveLength(0);

    const broke = build({ env: { HIKU_REVIEW_DAILY_USD: '0.2' } });
    const payload = await queuedJob(broke, 11);
    broke.db.spend = 0.1;
    expect(await broke.service.handle(payload)).toMatchObject({ outcome: 'defer', delaySeconds: 900 });
    expect(broke.driver.calls).toHaveLength(0);
  });

  it('does nothing when the switch is off', async () => {
    const t = build({ env: { HIKU_REVIEWS_ENABLED: 'false' } });
    await t.service.handle({ runId: uuid(5), candidateId: uuid(11), criteria: CRITERIA, requestedBy: uuid(900), conversationId: null });
    expect(t.driver.calls).toHaveLength(0);
    expect(t.loader.loads).toBe(0);
  });

  it('a call that must be "cannot judge" is stored without a model call', async () => {
    const t = build();
    const payload = await queuedJob(t, 11);
    const load = t.loader.load.bind(t.loader);
    t.loader.load = async (id) => {
      const r = await load(id);
      if (r.ok) r.input.turns = r.input.turns.slice(0, 3);
      return r;
    };
    await t.service.handle(payload);
    expect(t.driver.calls).toHaveLength(0);
    expect(t.db.history[0]).toMatchObject({ verdict: 'cannot_judge', agreement: 'not_comparable', confidence: 'low', costUsd: 0 });
  });

  it('an erasure that opens while the review runs stores nothing and ends the run as failed; a store bug is thrown for a queue retry', async () => {
    const t = build();
    t.db.storeRefusal = { ok: false, code: 'erasure_or_restriction_open', sqlstate: '55000' };
    const payload = await queuedJob(t, 11);
    await t.service.handle(payload);
    expect(t.db.history).toHaveLength(0);
    expect(t.db.runs.get(payload.runId)!.status).toBe('failed');
    t.db.storeRefusal = { ok: false, code: 'store_failed' };
    await expect(t.service.handle(payload)).rejects.toThrow('review_store_failed');
  });

  it('keeps the shared allowance reading fresh from a step that reports one', async () => {
    const t = build();
    t.driver.push({ ok: true, text: JSON.stringify(goodOutput()), model_reported: 'm', usage: { input_tokens: 1, output_tokens: 1, cache_read_input_tokens: 0, cache_creation_input_tokens: 0, thinking_tokens: 0 }, cost_usd: 0.1, duration_ms: 1, rate_limit: { utilization: 0.4, type: 'five_hour', resets_at: null, status: 'ok', is_using_overage: false, overage_status: null }, safety_stops: null, effort_requested: 'medium', credential_expires_at: null });
    await t.service.handle(await queuedJob(t, 11));
    expect(t.observe).toHaveBeenCalledWith(expect.objectContaining({ utilization: 0.4, usingOverage: false }));
  });
});

describe('review.results', () => {
  it('returns what a run has finished, progress and an estimate, and waits only up to the limit', async () => {
    const t = build();
    const a = await t.start([11, 12]);
    if (!a.ok || !a.runId) throw new Error('start');
    await t.service.handle(t.job(11, a.runId));
    let now = NOW;
    (t.service as unknown as { d: { clock: () => number; sleep: (ms: number) => Promise<void> } }).d.clock = () => now;
    (t.service as unknown as { d: { sleep: (ms: number) => Promise<void> } }).d.sleep = async (ms) => { now += ms; };
    const r = await t.service.results({ runId: a.runId, waitSeconds: 3 });
    expect(r!.progress).toEqual({ done: 1, waiting: 1, failed: 0, withheld: 0 });
    expect(r!.etaSeconds).toBe(70);
    expect(now - NOW).toBeGreaterThanOrEqual(3000);
    expect(now - NOW).toBeLessThan(16_000);
    expect((await t.service.results({ runId: a.runId, waitSeconds: 99 }))!.progress.waiting).toBe(1);
    expect(now - NOW).toBeLessThanOrEqual(3000 + 16_000);
  });

  it('only the user who started a run reads it, an unknown run is null, and a candidate under an appeal is withheld', async () => {
    const t = build();
    const a = await t.start([11]);
    if (!a.ok || !a.runId) throw new Error('start');
    await t.service.handle(t.job(11, a.runId));
    expect(await t.service.results({ runId: a.runId, waitSeconds: 0, requestedBy: uuid(999) })).toBeNull();
    expect(await t.service.results({ runId: uuid(404), waitSeconds: 0 })).toBeNull();
    expect((await t.service.results({ runId: a.runId, waitSeconds: 0, requestedBy: uuid(900) }))!.items[0]!.state).toBe('done');
    t.loader.refusals.set(uuid(11), 'decision_blocked');
    const hidden = await t.service.results({ candidateIds: [uuid(11)], waitSeconds: 0 });
    expect(hidden!.items[0]).toMatchObject({ state: 'withheld', review: null });
    expect(hidden!.progress.withheld).toBe(1);
  });

  it('a review of an older call, or by an older prompt, is flagged stale', async () => {
    const t = build();
    await t.service.handle(await queuedJob(t, 11));
    t.loader.latest.set(uuid(11), uuid(77));
    expect((await t.service.results({ candidateIds: [uuid(11)], waitSeconds: 0 }))!.items[0]).toMatchObject({ state: 'done', stale: true });
    expect((await t.service.results({ candidateIds: [uuid(12)], waitSeconds: 0 }))!.items[0]).toMatchObject({ state: 'none' });
  });
});

describe('helpers', () => {
  it('the hold reasons follow the chat\'s admission and the IST day starts at midnight IST', () => {
    const cfg = reviewConfig();
    const s = DEFAULT_RUNTIME_STATE;
    expect(reviewHold(cfg, s, NOW)).toBeNull();
    expect(reviewHold(cfg, { ...s, halted: true }, NOW)).toBe('halted');
    expect(reviewHold(cfg, { ...s, loginState: 'model_unavailable' }, NOW)).toBe('model_unavailable');
    expect(reviewHold(cfg, { ...s, allowanceUtilization: 0.95 }, NOW)).toBe('allowance_stop');
    expect(reviewHold(cfg, { ...s, allowanceUtilization: 0.95, allowanceResetsAt: '2026-12-19T09:00:00.000Z' }, NOW)).toBeNull();
    expect(reviewHold(cfg, { ...s, allowanceUsingOverage: true }, NOW)).toBe('overage');
    expect(istDayStartIso(NOW)).toBe('2026-12-18T18:30:00.000Z');
  });

  it('a job payload read back from the queue is validated', () => {
    const ok = { runId: uuid(5), candidateId: uuid(11), criteria: CRITERIA, requestedBy: uuid(900), conversationId: null };
    expect(asReviewPayload(ok)).toMatchObject({ candidateId: uuid(11) });
    expect(asReviewPayload({ ...ok, candidateId: 'x' })).toBeNull();
    expect(asReviewPayload({ ...ok, criteria: [{ key: 1 }] })).toBeNull();
    expect(asReviewPayload(null)).toBeNull();
    expect(REVIEW_QUEUE_NAME).toBe('hiku.review');
  });
});
