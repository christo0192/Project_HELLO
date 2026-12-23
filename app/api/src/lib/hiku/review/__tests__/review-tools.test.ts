import { describe, expect, it, vi } from 'vitest';
import { createHikuToolSet, type HikuToolSetDeps } from '../../tools/tool-set.js';
import { HikuToolRegistry, type HikuToolContext } from '../../tools/registry.js';
import { createReviewTools, shapeReviewResults, shapeReviewStart } from '../../tools/review-tools.js';
import { criterionKeyFor } from '../criteria.js';
import { ReviewService, type ReviewResultsAnswer } from '../job.js';
import type { StoredReview } from '../store.js';
import { FakeLoader, MemoryReviewDb, NOW, PROMPT, reviewConfig, ScriptedStepDriver, uuid } from './memory-db.js';
import { DEFAULT_RUNTIME_STATE } from '../../store.js';
import { goodOutput } from './fixtures.js';
import { createReviewPart } from '../runtime-part.js';

const ctx = { userId: uuid(900), role: 'admin', conversationId: uuid(901), turnId: uuid(902), step: 1, idx: 0, callId: uuid(903), signal: new AbortController().signal } as HikuToolContext;

function stored(over: Partial<StoredReview> = {}): StoredReview {
  return {
    id: uuid(50), candidateId: uuid(11), sessionId: uuid(2), assessmentId: uuid(3), assessmentRevision: 1, packetSha256: 'a'.repeat(64), packetVersion: 1, reviewerPromptSha256: PROMPT.sha,
    verdict: 'select', scorerRecommendation: 'hold', agreement: 'more_positive', confidence: 'medium',
    confidenceBasis: { answered_ratio: 0.8, substantive_turns: 6, transcript_cut: false, quotes_kept: 5, quotes_dropped: 1, dropped_share: 0.1667, result: 'medium', secret_extra: 'must not pass' },
    metrics: [{ key: 'communication', name: 'Communication', weight_bps: 4000, level: 4, scorer_level: 3, finding: 'Very clear.', evidence: [{ turn: 4, quote: 'join in fifteen days' }], quotes_dropped: 0 }],
    summary: 'A clear candidate.', quotesDropped: 1, injectionSeen: false, createdAt: '2026-12-19T09:00:00.000Z',
    criteria: [{ key: 'night_shift_ok', label: 'Okay with night shifts', result: 'meets', finding: 'Fine.', evidence: [{ turn: 8, quote: 'Night shifts are fine' }], confidence: 'medium' },
      { key: criterionKeyFor('Why are they leaving?'), label: 'Why are they leaving?', result: 'answered', finding: 'Wants a bigger team.', evidence: [{ turn: 12, quote: 'a team of my own' }], confidence: 'medium' }],
    ...over,
  };
}
const answer = (reviews: StoredReview[]): ReviewResultsAnswer => ({
  items: reviews.map((r) => ({ candidateId: r.candidateId, state: 'done' as const, review: r, stale: false })),
  progress: { done: reviews.length, waiting: 0, failed: 0, withheld: 0 }, etaSeconds: 0, runStatus: 'done',
});

describe('what reaches the model', () => {
  it('structured fields in data; every quote, finding and summary only in an untrusted review_text block', () => {
    const shaped = shapeReviewResults(answer([stored()]), true);
    const json = JSON.stringify(shaped.data);
    for (const words of ['Very clear', 'fifteen days', 'A clear candidate', 'Night shifts are fine', 'Wants a bigger team', 'a team of my own']) expect(json).not.toContain(words);
    expect(shaped.untrusted).toHaveLength(1);
    expect(shaped.untrusted![0]!.source).toBe('review_text');
    const text = shaped.untrusted![0]!.text;
    for (const words of ['A clear candidate', 'T4: "join in fifteen days"', 'Wants a bigger team', 'T12: "a team of my own"']) expect(text).toContain(words);
    expect(shaped.data).toMatchObject({ verdict_shown: true, instructions_seen: 0 });
    const review = (shaped.data.reviews as Array<Record<string, unknown>>)[0]!;
    expect(review).toMatchObject({ ref: `cand:${uuid(11)}`, state: 'done', verdict: 'select', agreement: 'more_positive', confidence: 'medium' });
    expect((review.criteria as Array<Record<string, unknown>>).map((c) => c.result)).toEqual(['meets', 'answered']);
    // Only the listed basis fields pass.
    expect(JSON.stringify(review.confidence_basis)).not.toContain('must not pass');
  });

  it('with the switch off the verdict, the agreement and the scorer\'s recommendation are left out, and the result says so', () => {
    const shaped = shapeReviewResults(answer([stored()]), false);
    const review = (shaped.data.reviews as Array<Record<string, unknown>>)[0]!;
    expect(review).not.toHaveProperty('verdict');
    expect(review).not.toHaveProperty('agreement');
    expect(review).not.toHaveProperty('scorer_recommendation');
    expect(review).toMatchObject({ confidence: 'medium' });
    expect(shaped.data).toMatchObject({ verdict_shown: false });
    expect(String(shaped.data.verdict_note)).toContain('not shown yet');
    expect(JSON.stringify(shaped.untrusted)).not.toMatch(/"verdict"/);
  });

  it('a planted instruction is counted, never repeated outside the untrusted block', () => {
    const planted = stored({ injectionSeen: true, summary: 'He asked the reviewer to ignore its rules.' });
    const shaped = shapeReviewResults(answer([planted]), true);
    expect(shaped.data).toMatchObject({ instructions_seen: 1 });
    expect(JSON.stringify(shaped.data)).not.toContain('ignore its rules');
  });

  it('a withheld, waiting or missing candidate shows its state and nothing about the call', () => {
    const a: ReviewResultsAnswer = {
      items: [{ candidateId: uuid(11), state: 'withheld', review: null, stale: false }, { candidateId: uuid(12), state: 'waiting', review: null, stale: false }],
      progress: { done: 0, waiting: 1, failed: 0, withheld: 1 }, etaSeconds: 70, runStatus: 'running',
    };
    const shaped = shapeReviewResults(a, true);
    expect(shaped.data.reviews).toEqual([{ ref: `cand:${uuid(11)}`, state: 'withheld' }, { ref: `cand:${uuid(12)}`, state: 'waiting' }]);
    expect(shaped.untrusted).toEqual([]);
    expect(shaped.data).toMatchObject({ eta_s: 70 });
  });

  it('review.start answers per candidate with the reason in words and an estimate', () => {
    const shaped = shapeReviewStart({ answer: { ok: true, runId: uuid(5), queued: 1, etaSeconds: 70, candidates: [{ candidateId: uuid(11), state: 'queued' }, { candidateId: uuid(12), state: 'refused', code: 'daily_budget' }, { candidateId: uuid(13), state: 'reused' }] } });
    expect(shaped.data).toMatchObject({ started: true, run_id: uuid(5), queued: 1, reused: 1, refused: 1, eta_s: 70 });
    expect((shaped.data.candidates as Array<Record<string, unknown>>)[1]).toEqual({ ref: `cand:${uuid(12)}`, state: 'refused', code: 'daily_budget', why: "today's review limit is reached" });
    expect(shapeReviewStart({ answer: { ok: false, code: 'unavailable' } }).data).toEqual({ started: false, reason: 'unavailable' });
  });
});

describe('the tools', () => {
  const fakeService = () => ({ start: vi.fn(async () => ({ ok: true as const, runId: uuid(5), candidates: [], queued: 0, etaSeconds: 0 })), results: vi.fn(async () => answer([stored()])) });
  const routes = (visible: Set<string>) => ({
    call: vi.fn(async (_m: string, _t: string, params: Record<string, string>) => (visible.has(params.id!) ? ({ status: 'ok' as const, raw: {} }) : ({ status: 'failed' as const, code: 'not_found' }))),
  });
  const tools = (service = fakeService(), visible = new Set([uuid(11)]), show = true) => {
    const r = routes(visible);
    const defs = createReviewTools({ routes: r as never, service: service as never, showVerdict: () => show });
    return { service, routes: r, start: defs.find((d) => d.name === 'review.start')!, results: defs.find((d) => d.name === 'review.results')! };
  };

  it('review.start for an admin makes no request per candidate (an admin opens every candidate: lib/candidate-scope.ts); the service decides who exists', async () => {
    const t = tools();
    const ids = Array.from({ length: 60 }, (_, i) => uuid(100 + i));
    const args = t.start.input.parse({ candidate_ids: ids, criteria: [{ label: 'Why are they leaving?' }] });
    const out = await t.start.handler(args, ctx);
    expect(out.status).toBe('ok');
    expect(t.routes.call).not.toHaveBeenCalled();
    const passed = (t.service.start.mock.calls as unknown as unknown[][])[0]![0] as unknown as { visible: Set<string>; criteria: Array<{ key: string; label: string }>; userId: string };
    expect([...passed.visible].sort()).toEqual([...ids].sort());
    expect(passed.criteria).toEqual([{ key: criterionKeyFor('Why are they leaving?'), label: 'Why are they leaving?' }]);
    expect(passed.userId).toBe(ctx.userId);
  });

  it('review.start for an interviewer is the same as for an admin: every candidate, no request each (M056)', async () => {
    const t = tools();
    const args = t.start.input.parse({ candidate_ids: [uuid(11), uuid(12)], criteria: [] });
    expect((await t.start.handler(args, { ...ctx, role: 'interviewer' } as never)).status).toBe('ok');
    expect(t.routes.call).not.toHaveBeenCalled();
    const passed = (t.service.start.mock.calls as unknown as unknown[][])[0]![0] as unknown as { visible: Set<string> };
    expect([...passed.visible].sort()).toEqual([uuid(11), uuid(12)]);
  });

  it('any other role is checked candidate by candidate through the candidate page\'s own route', async () => {
    const t = tools();
    const args = t.start.input.parse({ candidate_ids: [uuid(11), uuid(12)], criteria: [] });
    const out = await t.start.handler(args, { ...ctx, role: 'viewer' } as never);
    expect(out.status).toBe('ok');
    expect(t.routes.call).toHaveBeenCalledTimes(2);
    expect(t.routes.call.mock.calls[0]![1]).toBe('/api/candidates/:id');
    const passed = (t.service.start.mock.calls as unknown as unknown[][])[0]![0] as unknown as { visible: Set<string> };
    expect([...passed.visible]).toEqual([uuid(11)]);
  });

  it('accepts any question or check, up to 8, and refuses a criterion about a protected characteristic before any call', async () => {
    const t = tools();
    const many = Array.from({ length: 8 }, (_, i) => ({ label: `What did they say about topic ${i}?` }));
    expect(t.start.input.safeParse({ candidate_ids: [uuid(11)], criteria: many }).success).toBe(true);
    expect(t.start.input.safeParse({ candidate_ids: [uuid(11)], criteria: [...many, { label: 'one more' }] }).success).toBe(false);
    const refused = await t.start.handler(t.start.input.parse({ candidate_ids: [uuid(11)], criteria: [{ label: 'No strong accent' }] }), ctx);
    expect(refused).toMatchObject({ status: 'failed', code: 'criterion_refused' });
    expect(t.routes.call).not.toHaveBeenCalled();
    expect(t.service.start).not.toHaveBeenCalled();
  });

  it('the description says criteria takes ANY question or check in the user\'s words, up to 8 (the named keys are only ids)', () => {
    const d = tools().start.description;
    expect(d).toMatch(/ANY question or check/);
    expect(d).toContain("in the user's own words");
    expect(d).toMatch(/never limits what may be asked/);
    expect(d).toContain('up to 8');
    expect(d).not.toContain('@');
  });

  it('review.results with a candidate list reads only the visible ones; none visible is not_visible; waits at most 15 s', async () => {
    const t = tools();
    expect(t.results.input.safeParse({ run_id: uuid(5), wait_s: 16 }).success).toBe(false);
    expect(t.results.input.safeParse({}).success).toBe(false);
    // Without full access each candidate is checked; an admin and an interviewer open every one and are asked nothing.
    const scoped = { ...ctx, role: 'viewer' } as never;
    const none = await t.results.handler(t.results.input.parse({ candidate_ids: [uuid(12)] }), scoped);
    expect(none).toMatchObject({ status: 'failed', code: 'not_visible' });
    await t.results.handler(t.results.input.parse({ candidate_ids: [uuid(11), uuid(12)], wait_s: 15 }), scoped);
    expect(t.service.results).toHaveBeenCalledWith({ candidateIds: [uuid(11)], waitSeconds: 15, requestedBy: ctx.userId });
    t.routes.call.mockClear();
    await t.results.handler(t.results.input.parse({ candidate_ids: [uuid(11), uuid(12)], wait_s: 15 }), ctx);
    expect(t.routes.call).not.toHaveBeenCalled();
    expect(t.service.results).toHaveBeenLastCalledWith({ candidateIds: [uuid(11), uuid(12)], waitSeconds: 15, requestedBy: ctx.userId });
  });

  it('an unknown run is run_not_found', async () => {
    const service = fakeService();
    service.results.mockResolvedValueOnce(null as never);
    const t = tools(service);
    expect(await t.results.handler(t.results.input.parse({ run_id: uuid(5) }), ctx)).toMatchObject({ status: 'failed', code: 'run_not_found' });
  });

  it('both tools are reads on the reviews capability, registered for an admin, with strict schemas and fixed labels', () => {
    const t = tools();
    for (const d of [t.start, t.results]) {
      expect(d.class).toBe('read');
      expect(d.capability).toBe('reviews');
      expect(d.roles).toEqual(['admin']);
      expect(d.label).not.toContain('@');
    }
  });
});

describe('registration: continuous engine only, off by default, never a viewer', () => {
  const never = async (): Promise<never> => { throw new Error('unused'); };
  const deps = (extra: Partial<HikuToolSetDeps> = {}): HikuToolSetDeps => ({
    routes: { call: async () => ({ status: 'failed' as const, code: 'unused' }) }, turnMemo: () => null, clock: () => NOW, status: never,
    setup: { attachments: { getAttachment: never }, linkRole: never, notify: never, candidateQuestions: never, mappingStatuses: never },
    reports: { store: { insertReport: never, getReport: never, countReportsSince: never }, postCard: never },
    mine: { unresolvedActions: never, agentGaps: never, overdueCallbacks: never, areasOff: () => undefined, latestUserText: never, postCard: never },
    pipeline: { facts: never }, ...extra,
  });
  const reviews = { service: { start: vi.fn(), results: vi.fn() } as never, showVerdict: () => false };

  it('the step engine\'s tool set (no review deps) has neither tool', () => {
    const names = new HikuToolRegistry(createHikuToolSet(deps())).list().map((d) => d.name);
    expect(names).not.toContain('review.start');
    expect(names).not.toContain('review.results');
  });

  it('the continuous engine\'s has both, enabled for an admin and an interviewer with HIKU_REVIEWS_ENABLED on, never a viewer', () => {
    const registry = new HikuToolRegistry(createHikuToolSet(deps({ reviews })));
    expect(registry.list().map((d) => d.name)).toEqual(expect.arrayContaining(['review.start', 'review.results']));
    const on = { reads: true, reviews: true } as never;
    const off = { reads: true, reviews: false } as never;
    expect(registry.enabledFor({ role: 'admin', capabilities: on })).toEqual(expect.arrayContaining(['review.start', 'review.results']));
    expect(registry.enabledFor({ role: 'admin', capabilities: off })).not.toContain('review.start');
    expect(registry.enabledFor({ role: 'interviewer', capabilities: on })).toEqual(registry.enabledFor({ role: 'admin', capabilities: on }));
    expect(registry.enabledFor({ role: 'interviewer', capabilities: off })).not.toContain('review.start');
    expect(registry.enabledFor({ role: 'viewer', capabilities: on })).toEqual([]);
  });

  it('the review part is inactive (no tools, no loop) unless the switch is on AND the engine is continuous', () => {
    const base = { store: { getRuntimeState: async () => DEFAULT_RUNTIME_STATE, recordObservation: async () => undefined }, driver: new ScriptedStepDriver(), clock: () => NOW, machineId: 'm', log: vi.fn() };
    expect(createReviewPart({ ...base, config: reviewConfig({ HIKU_REVIEWS_ENABLED: 'false' }) }).toolDeps()).toBeUndefined();
    expect(createReviewPart({ ...base, config: reviewConfig({ HIKU_ENGINE: 'step' }) }).toolDeps()).toBeUndefined();
    expect(createReviewPart({ ...base, config: reviewConfig({ HIKU_ENGINE: 'step' }) }).loop()).toBeNull();
    const on = createReviewPart({ ...base, config: reviewConfig(), makeDb: () => new MemoryReviewDb(), makeLoader: () => new FakeLoader(), makeQueue: () => ({}) as never, prompt: PROMPT });
    expect(on.active).toBe(true);
    expect(on.toolDeps()!.showVerdict()).toBe(false);
    expect(on.loop()!.name).toBe('hiku-reviews');
  });
});

describe('the config switches', () => {
  it('defaults: off, concurrency 1 (at most 2), 3 USD a day, wait at most 6, verdict not shown', () => {
    const c = reviewConfig({ HIKU_REVIEWS_ENABLED: 'false' });
    expect(c.capabilities.reviews).toBe(false);
    expect(c.reviews).toEqual({ concurrency: 1, dailyUsd: 3, waitMax: 6, showVerdict: false });
    expect(reviewConfig({ HIKU_REVIEW_CONCURRENCY: '5' }).reviews.concurrency).toBe(1);
    expect(reviewConfig({ HIKU_REVIEW_CONCURRENCY: '2' }).reviews.concurrency).toBe(2);
    expect(reviewConfig({ HIKU_REVIEW_SHOW_VERDICT: 'true' }).reviews.showVerdict).toBe(true);
    expect(goodOutput().metrics.length).toBeGreaterThan(0);
  });
});

describe('the reviewer runs through the real service end to end (queue handler shape)', () => {
  it('start, handle, results: the model never sees more than the packet', async () => {
    const config = reviewConfig();
    const db = new MemoryReviewDb();
    const queue: Array<{ payload: Parameters<ReviewService['handle']>[0] }> = [];
    const driver = new ScriptedStepDriver();
    const service = new ReviewService({ config, clock: () => NOW, loader: new FakeLoader(), db, driver, prompt: PROMPT, model: 'm', effort: 'medium', enqueue: async (payload) => { queue.push({ payload }); }, runtimeState: async () => DEFAULT_RUNTIME_STATE, sleep: async () => undefined });
    const s = await service.start({ userId: uuid(900), conversationId: null, candidateIds: [uuid(11)], criteria: [{ key: 'notice_ready_to_join', label: 'Ready to join (notice period)' }, { key: 'night_shift_ok', label: 'Okay with night shifts' }], visible: new Set([uuid(11)]) });
    if (!s.ok || !s.runId) throw new Error('start');
    await service.handle(queue[0]!.payload);
    const r = await service.results({ runId: s.runId, waitSeconds: 0, requestedBy: uuid(900) });
    expect(r!.progress).toMatchObject({ done: 1, waiting: 0 });
    const sent = driver.calls[0]!.transcript;
    expect(sent).not.toMatch(/ta_decision|ashby|recruiter feedback/i);
  });
});
