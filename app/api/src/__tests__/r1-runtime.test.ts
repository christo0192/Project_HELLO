/**
 * The dedicated R1 queue runtime (plan 6.7): off by default, its own handler set, a fail-closed
 * `r1_settings.enabled` claim gate, the final-attempt/DLQ behaviour, and the status loop. The
 * structural half pins that the phone runtime's handler set is untouched (fence 3). M034 S09: the
 * assessment handler's `onResult` is the Meet scorecard-ready hook; with Meet off scoring makes exactly
 * the database calls it made before.
 */
import { afterEach, describe, expect, it, vi } from 'vitest';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { Queue } from '../lib/queue/index.js';
import { MemoryAdapter } from '../lib/queue/memory-adapter.js';
import {
  R1_ASSESSMENT_QUEUE,
  R1_DEFERRABLE_CODES,
  R1_PROVIDER_DEFER_MAX_COUNT,
  R1_PROVIDER_DEFER_MAX_MS,
  R1_PROVIDER_DEFER_REASON,
  R1_PROVIDER_DEFER_SECONDS,
  R1_TIMEOUT_CODES,
  R1_TIMEOUT_DEFER_MAX_COUNT,
  createR1AssessmentHandler,
  createR1FinalDeferralGuard,
} from '../lib/r1/assessment-handler.js';
import { R1_BREAKER_COOLDOWN_MS } from '../lib/r1/deepseek-runner.js';
import { BusinessError, ProviderError } from '../lib/provider-resilience.js';
import { ScorecardValidationError } from '../lib/scorecards/domain.js';
import { R1_RUNTIME_BOUNDS, R1_RUNTIME_QUEUES, createR1Runtime } from '../lib/r1/runtime.js';
import { getR1Config } from '../lib/r1/config.js';
import { R1_ASSESSMENT_CONCURRENCY_MAX, env, r1AssessmentConcurrencyFrom } from '../lib/env.js';
import { DeepseekError } from '../lib/deepseek.js';
import { R1_METRICS } from '../lib/r1/rubric.js';
import {
  SESSION_ID,
  ROUND_ID,
  baseTables,
  createFakeDb,
  happyRpc,
  type Tables,
} from './support/r1-fake-db.js';
import { cleanLogRows, interviewRows, modelAnswer } from './support/r1-scorer.js';
import type { QueueJob } from '../lib/queue/types.js';
import { getR1MeetConfig, getR1MeetFeedbackConfig } from '../lib/r1/meet/config.js';
import type { FakeDb } from './support/r1-fake-db.js';
import { STAFF_USER_ID, WEB_ORIGIN_FIXTURE } from './support/r1-meet-harness.js';
import { FAKE_RECALL_API_KEY } from './support/recall-fake.js';

const here = path.dirname(fileURLToPath(import.meta.url));
const src = path.resolve(here, '..');
const rows = interviewRows();

const allScores = (score: number) => Object.fromEntries(R1_METRICS.map((metric) => [metric.key, score]));

function tablesWithInterview(): Tables {
  const tables = baseTables();
  tables.transcript_turns = rows.map((row) => ({ ...row, session_id: SESSION_ID, is_gate: false }));
  tables.r1_admin_log = cleanLogRows().map((row) => ({ ...row, session_id: SESSION_ID, round_id: ROUND_ID }));
  return tables;
}

function makeQueue() {
  const clock = (): string => '2026-10-06T10:00:00.000Z';
  return new Queue(new MemoryAdapter({ clock }), { clock });
}

const ENABLED = { enabled: true, status: 'enabled' as const };

describe('construction gate', () => {
  it('constructs nothing unless R1_ENABLED is exactly "true"', () => {
    expect(createR1Runtime({ config: { enabled: false, status: 'disabled' } })).toBeNull();
    expect(createR1Runtime({ config: { enabled: false, status: 'invalid', reason: 'x' } })).toBeNull();
    // The shipped default (no R1_ENABLED in the test environment) is off.
    expect(getR1Config({}).enabled).toBe(false);
    expect(createR1Runtime({ config: getR1Config({}) })).toBeNull();
    expect(createR1Runtime({ config: getR1Config({ R1_ENABLED: 'yes' }) })).toBeNull();
  });

  it('builds a runtime that claims only the R1 queues and arms no timer until started', () => {
    const db = createFakeDb(baseTables());
    const runtime = createR1Runtime({ config: ENABLED, client: db.client as never, queue: makeQueue() })!;
    expect(runtime).not.toBeNull();
    // R1-REC: the recording lane (finalize, erase, sweep) joined the assessment queue, on a second runner,
    // with a fourth loop (r1-sweep) that enqueues one sweep per 15-minute bucket.
    expect([...runtime.queues]).toEqual(['r1.assessment', 'r1.recording.finalize', 'r1.recording.erase', 'r1.sweep', 'r1.recording.meet_video']);
    expect(R1_RUNTIME_QUEUES).toEqual(['r1.assessment', 'r1.recording.finalize', 'r1.recording.erase', 'r1.sweep', 'r1.recording.meet_video']);
    expect(runtime.scheduler.running()).toBe(false);
    expect(Object.keys(runtime.loopIntervalsMs)).toEqual(['r1-assessment', 'r1-status', 'r1-storage', 'r1-sweep']);
    expect(db.fromCalls).toEqual([]);
  });
});

describe('claim gate (r1_settings.enabled, cached, fail closed)', () => {
  async function enqueueScoring(queue: Queue, options: { maxAttempts?: number } = {}) {
    await queue.enqueue(R1_ASSESSMENT_QUEUE, { session_id: SESSION_ID }, options);
  }

  it('does not claim while R1 is disabled in settings and claims once it is enabled', async () => {
    const tables = tablesWithInterview();
    tables.r1_settings![0]!.enabled = false;
    const db = createFakeDb(tables);
    const queue = makeQueue();
    await enqueueScoring(queue);
    const infer = vi.fn(async () => modelAnswer(rows, allScores(3)));
    let nowMs = Date.parse('2026-10-06T10:00:00Z');
    const runtime = createR1Runtime({
      config: ENABLED, client: db.client as never, queue, infer, now: () => new Date(nowMs),
    })!;

    await runtime.tickAll();
    expect(infer).not.toHaveBeenCalled();
    expect(db.tables.assessments).toHaveLength(0);

    // The verdict is cached for 5 s: flipping the switch is not seen immediately...
    tables.r1_settings![0]!.enabled = true;
    nowMs += R1_RUNTIME_BOUNDS.enabledCacheMs - 1;
    await runtime.tickAll();
    expect(infer).not.toHaveBeenCalled();
    // ...but is after the cache window.
    nowMs += 2;
    await runtime.tickAll();
    await runtime.runner.stop();
    expect(infer).toHaveBeenCalledTimes(3);
    expect(db.tables.assessments).toHaveLength(1);
    expect(db.tables.assessments![0]!.recommendation).toBe('advance');
    expect(runtime.snapshot().jobEvents.completed).toBe(1);
    expect(await queue.getDlqJobs()).toHaveLength(0);
  });

  it('fails closed when the settings row cannot be read', async () => {
    const db = createFakeDb(tablesWithInterview());
    const queue = makeQueue();
    await enqueueScoring(queue);
    const failing = {
      ...db.client,
      from: (table: string) => {
        if (table === 'r1_settings') throw new Error('connection refused');
        return db.client.from(table);
      },
    };
    const infer = vi.fn(async () => modelAnswer(rows, allScores(3)));
    const runtime = createR1Runtime({ config: ENABLED, client: failing as never, queue, infer })!;
    await runtime.tickAll();
    await runtime.runner.stop();
    expect(infer).not.toHaveBeenCalled();
    expect(db.tables.assessments).toHaveLength(0);
    expect(runtime.snapshot().jobEvents.not_admitted).toBeGreaterThanOrEqual(1);
  });

  it('never claims a phone queue job: it is not one of its queues', async () => {
    const db = createFakeDb(tablesWithInterview());
    const queue = makeQueue();
    await queue.enqueue('phone.assessment', { session_id: SESSION_ID, attempt_id: SESSION_ID });
    await queue.enqueue('phone.dial', { engagement_id: SESSION_ID });
    const infer = vi.fn(async () => modelAnswer(rows, allScores(3)));
    const runtime = createR1Runtime({ config: ENABLED, client: db.client as never, queue, infer })!;
    await runtime.tickAll();
    await runtime.runner.stop();
    expect(infer).not.toHaveBeenCalled();
    expect(runtime.snapshot().jobEvents.claimed ?? 0).toBe(0);
    // Both phone jobs are still claimable by the phone runtime.
    expect(await queue.claim('phone.assessment', { leaseSeconds: 30, owner: 'phone' })).not.toBeNull();
    expect(await queue.claim('phone.dial', { leaseSeconds: 30, owner: 'phone' })).not.toBeNull();
  });

  it('retries a failing job and dead-letters it with a sanitized code, recording the placeholder first', async () => {
    const db = createFakeDb(tablesWithInterview(), happyRpc());
    const queue = makeQueue();
    await enqueueScoring(queue, { maxAttempts: 1 });
    // Not a provider outage (those defer): an oversized answer cannot be fixed by waiting.
    const infer = vi.fn(async () => { throw new DeepseekError('output_limit'); });
    const runtime = createR1Runtime({ config: ENABLED, client: db.client as never, queue, infer })!;
    await runtime.tickAll();
    await runtime.runner.stop();

    const dlq = await queue.getDlqJobs();
    expect(dlq).toHaveLength(1);
    expect(dlq[0]!.name).toBe('r1.assessment');
    expect(dlq[0]!.errorMessage).toBe('deepseek_output_limit');
    // The final attempt left HR a human_review record before dead-lettering.
    expect(db.tables.assessments).toHaveLength(1);
    expect(db.tables.assessments![0]!.raw.r1.outcome).toBe('scoring_failed');
    expect(runtime.snapshot().jobEvents.failed).toBe(1);
  });
});

describe('the status loop', () => {
  it('closes due pending rejects through the RPC, only while R1 is enabled', async () => {
    const tables = tablesWithInterview();
    const db = createFakeDb(tables, (fn) => (fn === 'r1_apply_due_pending_rejects' ? { data: 2 } : { data: { status: 'ok' } }));
    const now = new Date('2026-10-07T10:00:00Z');
    const runtime = createR1Runtime({ config: ENABLED, client: db.client as never, queue: makeQueue(), now: () => now })!;
    await runtime.tickAll();
    await runtime.runner.stop();
    const sweep = db.rpcCalls.filter((call) => call.fn === 'r1_apply_due_pending_rejects');
    expect(sweep).toHaveLength(1);
    expect(sweep[0]!.args).toEqual({ p_now: now.toISOString(), p_limit: R1_RUNTIME_BOUNDS.pendingRejectBatch });
    expect(runtime.snapshot()).toMatchObject({ lastStatusApplied: 2, statusLoopErrors: 0 });

    const off = baseTables();
    off.r1_settings![0]!.enabled = false;
    const offDb = createFakeDb(off);
    const offRuntime = createR1Runtime({ config: ENABLED, client: offDb.client as never, queue: makeQueue() })!;
    await offRuntime.tickAll();
    await offRuntime.runner.stop();
    expect(offDb.rpcCalls).toHaveLength(0);
  });

  it('counts an RPC error or throw without crashing the loop', async () => {
    const errDb = createFakeDb(baseTables(), () => ({ error: { message: 'down' } }));
    const errRuntime = createR1Runtime({ config: ENABLED, client: errDb.client as never, queue: makeQueue() })!;
    await errRuntime.tickAll();
    await errRuntime.runner.stop();
    expect(errRuntime.snapshot().statusLoopErrors).toBe(1);

    const base = createFakeDb(baseTables());
    const throwing = { ...base.client, rpc: async () => { throw new Error('boom'); } };
    const throwRuntime = createR1Runtime({ config: ENABLED, client: throwing as never, queue: makeQueue() })!;
    await throwRuntime.tickAll();
    await throwRuntime.runner.stop();
    expect(throwRuntime.snapshot().statusLoopErrors).toBe(1);
  });

  it('starts and stops its scheduler cleanly', async () => {
    const db = createFakeDb(baseTables());
    const timers: Array<() => void> = [];
    const runtime = createR1Runtime({
      config: ENABLED,
      client: db.client as never,
      queue: makeQueue(),
      scheduler: {
        random: () => 0.5,
        setTimer: (fn) => { timers.push(fn); return {}; },
        clearTimer: () => undefined,
      },
    })!;
    runtime.scheduler.start();
    expect(runtime.scheduler.running()).toBe(true);
    expect(timers).toHaveLength(4);
    await runtime.stop();
    expect(runtime.scheduler.running()).toBe(false);
    expect(runtime.runner.stopped()).toBe(true);
    expect(runtime.storageRunner.stopped()).toBe(true);
  });
});

describe('scoring concurrency (M019, R1_ASSESSMENT_CONCURRENCY)', () => {
  /** A gate every model call waits on, so jobs stay in flight until the test releases them. */
  function gatedInfer() {
    let release!: () => void;
    const gate = new Promise<void>((resolve) => { release = resolve; });
    const infer = vi.fn(async () => {
      await gate;
      return modelAnswer(rows, allScores(3));
    });
    return { infer, release };
  }

  it('parses the knob without ever throwing: default 1, integers clamped to 1..8', () => {
    expect(R1_ASSESSMENT_CONCURRENCY_MAX).toBe(8);
    for (const raw of [undefined, null, '', '   ', 'abc', '2.5', 2.5, Number.NaN, Number.POSITIVE_INFINITY, {}, true]) {
      expect(r1AssessmentConcurrencyFrom(raw), String(raw)).toBe(1);
    }
    expect(r1AssessmentConcurrencyFrom('0')).toBe(1);
    expect(r1AssessmentConcurrencyFrom('-3')).toBe(1);
    expect(r1AssessmentConcurrencyFrom('1')).toBe(1);
    expect(r1AssessmentConcurrencyFrom('3')).toBe(3);
    expect(r1AssessmentConcurrencyFrom(' 4 ')).toBe(4);
    expect(r1AssessmentConcurrencyFrom(5)).toBe(5);
    expect(r1AssessmentConcurrencyFrom('8')).toBe(8);
    expect(r1AssessmentConcurrencyFrom('9')).toBe(8);
    expect(r1AssessmentConcurrencyFrom('100')).toBe(8);
    // The shipped default (unset in the test environment) is today's one-at-a-time scoring.
    expect(env.r1AssessmentConcurrency).toBe(1);
  });

  it('defaults to one scoring job at a time (today), and clamps a seam value like the env', () => {
    const db = createFakeDb(baseTables());
    const build = (assessmentConcurrency?: number) => createR1Runtime({
      config: ENABLED, client: db.client as never, queue: makeQueue(), assessmentConcurrency,
    })!;
    expect(build().assessmentConcurrency).toBe(1);
    expect(build(0).assessmentConcurrency).toBe(1);
    expect(build(3).assessmentConcurrency).toBe(3);
    expect(build(50).assessmentConcurrency).toBe(8);
  });

  it('at the default runs the second job only after the first: one in flight at a time', async () => {
    const db = createFakeDb(tablesWithInterview(), happyRpc());
    const queue = makeQueue();
    await queue.enqueue(R1_ASSESSMENT_QUEUE, { session_id: SESSION_ID });
    await queue.enqueue(R1_ASSESSMENT_QUEUE, { session_id: SESSION_ID });
    const { infer, release } = gatedInfer();
    const runtime = createR1Runtime({ config: ENABLED, client: db.client as never, queue, infer })!;
    await runtime.runner.tick();
    expect(runtime.runner.inFlight()).toBe(1);
    release();
    await runtime.runner.stop();
    expect(runtime.runner.peakInFlight()).toBe(1);
  });

  it('runs several jobs in parallel, and parallel jobs for ONE session still store one assessment', async () => {
    // Two live jobs for one session cannot come from the 0116 trigger (one dedup key per session),
    // but a DLQ replay can race a live job. Both reach the model before either stores a row; the
    // second insert answers 23505 and adopts the first: one scored row, both jobs complete.
    const db = createFakeDb(tablesWithInterview(), happyRpc());
    const queue = makeQueue();
    await queue.enqueue(R1_ASSESSMENT_QUEUE, { session_id: SESSION_ID });
    await queue.enqueue(R1_ASSESSMENT_QUEUE, { session_id: SESSION_ID });
    const { infer, release } = gatedInfer();
    const runtime = createR1Runtime({
      config: ENABLED, client: db.client as never, queue, infer, assessmentConcurrency: 4,
    })!;
    await runtime.runner.tick();
    expect(runtime.runner.inFlight()).toBe(2);
    release();
    await runtime.runner.stop();
    expect(runtime.runner.peakInFlight()).toBe(2);
    // Each job made its own three runs (the race costs model calls, never a second row).
    expect(infer).toHaveBeenCalledTimes(6);
    expect(db.tables.assessments).toHaveLength(1);
    expect(db.tables.assessments![0]!.recommendation).toBe('advance');
    expect(runtime.snapshot().jobEvents.completed).toBe(2);
    expect(await queue.getDlqJobs()).toHaveLength(0);
  });

  it('the trigger dedup key keeps one live job per session, so parallel slots never double-score it', async () => {
    const db = createFakeDb(tablesWithInterview(), happyRpc());
    const queue = makeQueue();
    const dedupKey = `${R1_ASSESSMENT_QUEUE}:${SESSION_ID}`;
    await queue.enqueue(R1_ASSESSMENT_QUEUE, { session_id: SESSION_ID }, { dedupKey, maxAttempts: 5 });
    await queue.enqueue(R1_ASSESSMENT_QUEUE, { session_id: SESSION_ID }, { dedupKey, maxAttempts: 5 });
    const { infer, release } = gatedInfer();
    const runtime = createR1Runtime({
      config: ENABLED, client: db.client as never, queue, infer, assessmentConcurrency: 8,
    })!;
    await runtime.runner.tick();
    expect(runtime.runner.inFlight()).toBe(1);
    release();
    await runtime.runner.stop();
    expect(infer).toHaveBeenCalledTimes(3);
    expect(db.tables.assessments).toHaveLength(1);
    // A later job for the same, already scored session adopts the row: the model is not called again.
    await queue.enqueue(R1_ASSESSMENT_QUEUE, { session_id: SESSION_ID }, { dedupKey, maxAttempts: 5 });
    const again = createR1Runtime({
      config: ENABLED, client: db.client as never, queue, infer, assessmentConcurrency: 8,
    })!;
    await again.runner.tick();
    await again.runner.stop();
    expect(infer).toHaveBeenCalledTimes(3);
    expect(db.tables.assessments).toHaveLength(1);
    expect(again.snapshot().jobEvents.completed).toBe(1);
  });

  it('the 0116 trigger keys the job by session, the invariant the parallel runner relies on', () => {
    const migration = readFileSync(path.resolve(here, '../../../supabase/migrations/0116_r1_shared_session_fields.sql'), 'utf8');
    expect(migration).toContain("'r1.assessment:' || new.id::text");
    expect(migration).toMatch(/on conflict do nothing/);
  });
});

describe('the handler', () => {
  const job = (payload: unknown, attempts: number, maxAttempts: number): QueueJob<unknown> => ({
    id: 'job-1', name: R1_ASSESSMENT_QUEUE, payload, status: 'active', attempts, maxAttempts,
    priority: 0, scheduledAt: '2026-10-06T10:00:00Z', createdAt: '2026-10-06T10:00:00Z',
  });

  it('rejects a malformed payload with a stable code', async () => {
    const handler = createR1AssessmentHandler({ run: vi.fn() });
    for (const payload of [null, {}, { session_id: 'not-a-uuid' }, { session_id: 5 }, 'x']) {
      await expect(handler(job(payload, 1, 5))).rejects.toThrow('malformed_r1_assessment_payload');
    }
  });

  it('flags only the last claim as the final attempt', async () => {
    const run = vi.fn(async () => ({}) as never);
    const handler = createR1AssessmentHandler({ run });
    await handler(job({ session_id: SESSION_ID }, 4, 5));
    await handler(job({ session_id: SESSION_ID }, 5, 5));
    await handler(job({ session_id: SESSION_ID }, 1, 1));
    expect(run.mock.calls.map((call) => (call as unknown[])[1])).toEqual([
      expect.objectContaining({ finalAttempt: false }),
      expect.objectContaining({ finalAttempt: true }),
      expect.objectContaining({ finalAttempt: true }),
    ]);
  });

  it('completes (does not retry or dead-letter) a job whose consent was withdrawn after it was queued', async () => {
    const onResult = vi.fn();
    const run = vi.fn(async () => { throw new Error('r1_consent_withdrawn'); });
    const handler = createR1AssessmentHandler({ run, onResult });
    await expect(handler(job({ session_id: SESSION_ID }, 5, 5))).resolves.toBeUndefined();
    expect(onResult).not.toHaveBeenCalled();
    // Any other failure still takes the retry/DLQ path.
    const other = createR1AssessmentHandler({ run: async () => { throw new Error('r1_consent_read_error'); } });
    await expect(other(job({ session_id: SESSION_ID }, 1, 5))).rejects.toThrow('r1_consent_read_error');
  });

  it('reports each result to the observer', async () => {
    const onResult = vi.fn();
    const result = { sessionId: SESSION_ID } as never;
    const handler = createR1AssessmentHandler({ run: async () => result, onResult });
    await handler(job({ session_id: SESSION_ID }, 1, 5));
    expect(onResult).toHaveBeenCalledWith(result);
  });
});

describe('provider outages defer instead of dead-lettering', () => {
  const job = (overrides: Partial<QueueJob<unknown>> = {}): QueueJob<unknown> => ({
    id: 'job-1', name: R1_ASSESSMENT_QUEUE, payload: { session_id: SESSION_ID }, status: 'active',
    attempts: 5, maxAttempts: 5, priority: 0, scheduledAt: '2026-10-06T10:00:00Z',
    createdAt: '2026-10-06T10:00:00Z', ...overrides,
  });
  const failingWith = (error: Error) => createR1AssessmentHandler({
    run: async () => { throw error; },
    now: () => Date.parse('2026-10-06T12:00:00Z'),
  });

  it('defers for at least the breaker cooldown, with the sanitized reason', async () => {
    expect(R1_PROVIDER_DEFER_SECONDS).toBeGreaterThanOrEqual(R1_BREAKER_COOLDOWN_MS / 1000);
    expect(R1_PROVIDER_DEFER_REASON).toMatch(/^[a-z0-9_.:-]{1,64}$/);
    for (const code of ['deepseek_timeout', 'deepseek_connection', 'provider_circuit_open']) {
      await expect(failingWith(new Error(code))(job())).resolves.toEqual({
        outcome: 'defer',
        reasonCode: R1_PROVIDER_DEFER_REASON,
        delaySeconds: R1_PROVIDER_DEFER_SECONDS,
      });
    }
  });

  it('defers on the codes the service really produces for a provider outage', async () => {
    const { r1ErrorCode } = await import('../services/r1-assessment.js');
    for (const error of [
      new DeepseekError('timeout'),
      new DeepseekError('connection'),
      new ProviderError('circuit_open'),
      // A rate limit and any 5xx are the provider being unavailable too.
      new DeepseekError('protocol', 429),
      new DeepseekError('protocol', 500),
      new DeepseekError('protocol', 503),
    ]) {
      const handler = failingWith(new Error(r1ErrorCode(error), { cause: error }));
      await expect(handler(job())).resolves.toMatchObject({ outcome: 'defer' });
    }
  });

  it('the deferrable codes are an explicit set, and an exhausted balance or a bad key is not in it', () => {
    expect([...R1_DEFERRABLE_CODES].sort()).toEqual([
      'deepseek_connection',
      'deepseek_rate_limited',
      'deepseek_server_error',
      'deepseek_timeout',
      'provider_circuit_open',
      'provider_connection',
      'provider_timeout',
    ]);
    for (const code of [
      'deepseek_insufficient_balance', 'deepseek_auth', 'deepseek_protocol', 'deepseek_http_400',
      'deepseek_parse_error', 'deepseek_output_limit', 'deepseek_missing_api_key', 'r1_assessment_failed',
    ]) {
      expect(R1_DEFERRABLE_CODES.has(code), code).toBe(false);
    }
  });

  it('does NOT defer a failure waiting cannot fix: it still throws and takes the retry/DLQ path', async () => {
    const failures = [
      new DeepseekError('output_limit'),
      new DeepseekError('missing_api_key'),
      // 402 (balance exhausted), 401/403 (bad key), other 4xx, and a 200 with an unusable body.
      new DeepseekError('protocol', 402),
      new DeepseekError('protocol', 401),
      new DeepseekError('protocol', 403),
      new DeepseekError('protocol', 400),
      new DeepseekError('protocol'),
      new BusinessError(),
      new ScorecardValidationError('x', 'scorecard_invalid:result_count'),
      new Error('r1_attach_failed'),
      new Error('r1_session_not_completed'),
    ];
    const { r1ErrorCode } = await import('../services/r1-assessment.js');
    for (const error of failures) {
      const handler = failingWith(new Error(r1ErrorCode(error), { cause: error }));
      await expect(handler(job())).rejects.toThrow();
    }
  });

  it('stops deferring once the streak is older than the budget (the failure then counts)', async () => {
    const now = Date.parse('2026-10-06T12:00:00Z');
    const handler = failingWith(new Error('deepseek_timeout'));
    const within = new Date(now - R1_PROVIDER_DEFER_MAX_MS + 60_000).toISOString();
    const beyond = new Date(now - R1_PROVIDER_DEFER_MAX_MS - 1).toISOString();
    await expect(handler(job({ deferredAt: within }))).resolves.toMatchObject({ outcome: 'defer' });
    await expect(handler(job({ deferredAt: beyond }))).rejects.toThrow('deepseek_timeout');
  });

  it('stops deferring once the job has deferred the total cap (the count outlives a counted failure)', async () => {
    const now = Date.parse('2026-10-06T12:00:00Z');
    const handler = failingWith(new Error('deepseek_rate_limited'));
    // A fresh streak (a counted failure just reset `deferredAt`) does not reset the count.
    const freshStreak = new Date(now - 60_000).toISOString();
    await expect(handler(job({ deferCount: R1_PROVIDER_DEFER_MAX_COUNT - 1, deferredAt: freshStreak })))
      .resolves.toMatchObject({ outcome: 'defer' });
    await expect(handler(job({ deferCount: R1_PROVIDER_DEFER_MAX_COUNT, deferredAt: freshStreak })))
      .rejects.toThrow('deepseek_rate_limited');
    await expect(handler(job({ deferCount: R1_PROVIDER_DEFER_MAX_COUNT + 40 })))
      .rejects.toThrow('deepseek_rate_limited');
    // A job whose count was never reported (an older row shape) still defers within its streak.
    await expect(handler(job({ deferCount: undefined }))).resolves.toMatchObject({ outcome: 'defer' });
  });

  it('tells the service whether THIS failure will defer, from the same budget that decides it', async () => {
    const now = Date.parse('2026-10-06T12:00:00Z');
    const seen: Array<{ code: string; defers: boolean }> = [];
    const probe = (jobToRun: QueueJob<unknown>) => createR1AssessmentHandler({
      now: () => now,
      run: async (_sessionId, options) => {
        for (const code of [
          'deepseek_timeout', 'deepseek_rate_limited', 'deepseek_server_error', 'provider_circuit_open',
          'deepseek_insufficient_balance', 'deepseek_auth', 'deepseek_protocol',
        ]) {
          seen.push({ code, defers: options.willDefer!(code) });
        }
        throw new Error('deepseek_timeout');
      },
    })(jobToRun);

    await expect(probe(job())).resolves.toMatchObject({ outcome: 'defer' });
    expect(seen.filter((entry) => entry.defers).map((entry) => entry.code)).toEqual([
      'deepseek_timeout', 'deepseek_rate_limited', 'deepseek_server_error', 'provider_circuit_open',
    ]);
    expect(seen.filter((entry) => !entry.defers).map((entry) => entry.code)).toEqual([
      'deepseek_insufficient_balance', 'deepseek_auth', 'deepseek_protocol',
    ]);

    // With the provider-failure budget spent, no provider failure defers, and the handler agrees:
    // it throws. The breaker's refusal (no call was made) is the one code that still defers.
    seen.length = 0;
    await expect(probe(job({ deferCount: R1_PROVIDER_DEFER_MAX_COUNT }))).rejects.toThrow('deepseek_timeout');
    expect(seen.filter((entry) => entry.defers).map((entry) => entry.code)).toEqual(['provider_circuit_open']);
  });

  it('gives a TIMEOUT a much smaller deferral budget than a rate limit or a 5xx (it is the billed failure)', async () => {
    expect(R1_TIMEOUT_DEFER_MAX_COUNT).toBeGreaterThan(0);
    expect(R1_TIMEOUT_DEFER_MAX_COUNT).toBeLessThan(R1_PROVIDER_DEFER_MAX_COUNT);
    expect([...R1_TIMEOUT_CODES].sort()).toEqual(['deepseek_timeout', 'provider_timeout']);
    for (const code of R1_TIMEOUT_CODES) expect(R1_DEFERRABLE_CODES.has(code)).toBe(true);

    const spent = job({ deferCount: R1_TIMEOUT_DEFER_MAX_COUNT });
    const left = job({ deferCount: R1_TIMEOUT_DEFER_MAX_COUNT - 1 });
    for (const code of ['deepseek_timeout', 'provider_timeout']) {
      await expect(failingWith(new Error(code))(left)).resolves.toMatchObject({ outcome: 'defer' });
      await expect(failingWith(new Error(code))(spent)).rejects.toThrow(code);
    }
    // The same count does not touch the failures that cost nothing.
    for (const code of ['deepseek_rate_limited', 'deepseek_server_error', 'deepseek_connection', 'provider_connection']) {
      await expect(failingWith(new Error(code))(spent)).resolves.toMatchObject({ outcome: 'defer' });
    }
    // They keep the long cap.
    await expect(failingWith(new Error('deepseek_rate_limited'))(job({ deferCount: R1_PROVIDER_DEFER_MAX_COUNT - 1 })))
      .resolves.toMatchObject({ outcome: 'defer' });
    // A count that was never reported still defers a timeout (an older row shape).
    await expect(failingWith(new Error('deepseek_timeout'))(job({ deferCount: undefined })))
      .resolves.toMatchObject({ outcome: 'defer' });
  });

  it('the breaker REFUSING a call defers past the count caps (it made no call), but never past the streak', async () => {
    const now = Date.parse('2026-10-06T12:00:00Z');
    const handler = failingWith(new Error('provider_circuit_open'));
    // No call, no bill, no count: the caps that bound real failures do not apply to it.
    for (const deferCount of [0, R1_TIMEOUT_DEFER_MAX_COUNT, R1_PROVIDER_DEFER_MAX_COUNT, R1_PROVIDER_DEFER_MAX_COUNT + 40]) {
      await expect(handler(job({ deferCount }))).resolves.toMatchObject({ outcome: 'defer' });
    }
    // The streak bound still ends an endless run of refusals.
    const beyond = new Date(now - R1_PROVIDER_DEFER_MAX_MS - 1).toISOString();
    await expect(handler(job({ deferCount: R1_PROVIDER_DEFER_MAX_COUNT, deferredAt: beyond })))
      .rejects.toThrow('provider_circuit_open');
  });

  it('reports a deferral on the FINAL attempt (and only that) so the runtime can guard its commit', async () => {
    const onFinalDeferral = vi.fn();
    const handler = (error: Error) => createR1AssessmentHandler({
      run: async () => { throw error; },
      now: () => Date.parse('2026-10-06T12:00:00Z'),
      onFinalDeferral,
    });
    // Final attempt, deferred: reported with the job id, the session and the sanitized code.
    await expect(handler(new Error('deepseek_rate_limited'))(job({ id: 'job-final' })))
      .resolves.toMatchObject({ outcome: 'defer' });
    expect(onFinalDeferral).toHaveBeenCalledTimes(1);
    expect(onFinalDeferral).toHaveBeenCalledWith('job-final', { sessionId: SESSION_ID, code: 'deepseek_rate_limited' });

    // Not the final attempt: nothing to report (the job is simply retried if the commit fails).
    onFinalDeferral.mockClear();
    await expect(handler(new Error('deepseek_rate_limited'))(job({ attempts: 2 })))
      .resolves.toMatchObject({ outcome: 'defer' });
    // Final attempt but NOT deferred (balance, cap reached): the service wrote the placeholder.
    await expect(handler(new Error('deepseek_insufficient_balance'))(job())).rejects.toThrow();
    await expect(handler(new Error('deepseek_rate_limited'))(job({ deferCount: R1_PROVIDER_DEFER_MAX_COUNT })))
      .rejects.toThrow();
    expect(onFinalDeferral).not.toHaveBeenCalled();
  });

  it('through the real runtime: the job returns to delayed with its attempt refunded, no DLQ row', async () => {
    const db = createFakeDb(tablesWithInterview(), happyRpc());
    const queue = makeQueue();
    const queued = await queue.enqueue(R1_ASSESSMENT_QUEUE, { session_id: SESSION_ID }, { maxAttempts: 5 });
    const infer = vi.fn(async () => { throw new DeepseekError('timeout'); });
    const runtime = createR1Runtime({ config: ENABLED, client: db.client as never, queue, infer })!;
    await runtime.tickAll();
    await runtime.runner.stop();

    const after = await queue.getById(queued.id);
    expect(after).toMatchObject({ status: 'delayed', attempts: 0, deferReason: R1_PROVIDER_DEFER_REASON });
    expect(Date.parse(after!.scheduledAt) - Date.parse('2026-10-06T10:00:00.000Z'))
      .toBeGreaterThanOrEqual(R1_BREAKER_COOLDOWN_MS);
    expect(await queue.getDlqJobs()).toHaveLength(0);
    expect(runtime.snapshot().jobEvents.deferred).toBe(1);
    expect(runtime.snapshot().jobEvents.failed ?? 0).toBe(0);
    // A non-final attempt records nothing: HR simply has no assessment yet.
    expect(db.tables.assessments).toHaveLength(0);
  });

  it('on the last attempt a job that DEFERS leaves NO placeholder: it is alive and will be scored', async () => {
    const db = createFakeDb(tablesWithInterview(), happyRpc());
    const queue = makeQueue();
    const queued = await queue.enqueue(R1_ASSESSMENT_QUEUE, { session_id: SESSION_ID }, { maxAttempts: 1 });
    const infer = vi.fn(async () => { throw new DeepseekError('timeout'); });
    const runtime = createR1Runtime({ config: ENABLED, client: db.client as never, queue, infer })!;
    await runtime.tickAll();
    await runtime.runner.stop();
    expect(await queue.getDlqJobs()).toHaveLength(0);
    expect(await queue.getById(queued.id)).toMatchObject({ status: 'delayed', attempts: 0 });
    // The incident (owner test b58c7d9c): the placeholder said "scoring failed" while the job
    // lived on, and the row and the DLQ later disagreed. Nothing is written while it waits.
    expect(db.tables.assessments).toHaveLength(0);
    // Neither round RPC ran (the status loop's own sweep RPC is not one of them).
    expect(db.rpcCalls.filter((call) => /^r1_(attach_assessment|apply_status_effect)$/.test(call.fn))).toHaveLength(0);
  });

  it('the same failure past the deferral cap ends the job: DLQ and ONE placeholder with the real code', async () => {
    const db = createFakeDb(tablesWithInterview(), happyRpc());
    const infer = vi.fn(async () => { throw new DeepseekError('protocol', 429); });
    const handler = createR1AssessmentHandler({ client: db.client as never, infer });
    const finalClaim = (deferCount: number): QueueJob<unknown> => job({ deferCount });

    // One short of the cap: still deferring, still no placeholder.
    await expect(handler(finalClaim(R1_PROVIDER_DEFER_MAX_COUNT - 1))).resolves.toMatchObject({ outcome: 'defer' });
    expect(db.tables.assessments).toHaveLength(0);

    // At the cap: the failure is terminal. The service records the placeholder, then rethrows.
    await expect(handler(finalClaim(R1_PROVIDER_DEFER_MAX_COUNT))).rejects.toThrow('deepseek_rate_limited');
    expect(db.tables.assessments).toHaveLength(1);
    expect(db.tables.assessments![0]!.raw.r1).toMatchObject({ outcome: 'scoring_failed', code: 'deepseek_rate_limited' });
  });

  it('an open breaker past the cap still defers (no call is made) so the NEXT claim is a real probe', async () => {
    // The old rule made this terminal, which dead-lettered every outage as `provider_circuit_open`
    // (r1-scoring-outage.test.ts drives that end to end with the real breaker). A refusal makes
    // no call, so deferring it for the cooldown costs nothing; the probe that follows either
    // succeeds or fails with the REAL code, and that is the attempt that counts.
    const db = createFakeDb(tablesWithInterview(), happyRpc());
    const infer = vi.fn(async () => { throw new ProviderError('circuit_open'); });
    const handler = createR1AssessmentHandler({ client: db.client as never, infer });
    await expect(handler(job({ attempts: 2, deferCount: R1_PROVIDER_DEFER_MAX_COUNT })))
      .resolves.toMatchObject({ outcome: 'defer', delaySeconds: R1_PROVIDER_DEFER_SECONDS });
    // Even on the final attempt it records nothing: the job is alive and a probe is coming.
    await expect(handler(job({ attempts: 5, deferCount: R1_PROVIDER_DEFER_MAX_COUNT })))
      .resolves.toMatchObject({ outcome: 'defer' });
    expect(db.tables.assessments).toHaveLength(0);
  });

  it('a refusal is not an endless wait: past the streak bound it is terminal, with a placeholder on the last attempt', async () => {
    const db = createFakeDb(tablesWithInterview(), happyRpc());
    const infer = vi.fn(async () => { throw new ProviderError('circuit_open'); });
    const now = Date.parse('2026-10-06T12:00:00Z');
    const handler = createR1AssessmentHandler({ client: db.client as never, infer, now: () => now });
    const beyond = new Date(now - R1_PROVIDER_DEFER_MAX_MS - 1).toISOString();
    await expect(handler(job({ attempts: 2, deferredAt: beyond }))).rejects.toThrow('provider_circuit_open');
    expect(db.tables.assessments).toHaveLength(0);
    await expect(handler(job({ attempts: 5, deferredAt: beyond }))).rejects.toThrow('provider_circuit_open');
    expect(db.tables.assessments).toHaveLength(1);
    expect(db.tables.assessments![0]!.raw.r1).toMatchObject({ outcome: 'scoring_failed', code: 'provider_circuit_open' });
  });

  it('an open R1 breaker defers the job within the breaker cooldown instead of burning attempts', async () => {
    const db = createFakeDb(tablesWithInterview(), happyRpc());
    const queue = makeQueue();
    const queued = await queue.enqueue(R1_ASSESSMENT_QUEUE, { session_id: SESSION_ID }, { maxAttempts: 5 });
    const infer = vi.fn(async () => { throw new ProviderError('circuit_open'); });
    const runtime = createR1Runtime({ config: ENABLED, client: db.client as never, queue, infer })!;
    await runtime.tickAll();
    await runtime.runner.stop();
    expect(await queue.getDlqJobs()).toHaveLength(0);
    expect(await queue.getById(queued.id)).toMatchObject({ status: 'delayed', attempts: 0 });
  });
});

describe('the final-deferral guard (a deferral that does not commit must not leave HR nothing)', () => {
  const deferral = { sessionId: SESSION_ID, code: 'deepseek_rate_limited' };
  function fakeQueue(deferClaim: () => Promise<string>) {
    return {
      claim: vi.fn(async () => null),
      completeClaim: vi.fn(async () => true),
      failClaim: vi.fn(async () => 'retry_scheduled'),
      heartbeat: vi.fn(async () => true),
      deferClaim: vi.fn(deferClaim),
    };
  }
  const guarded = (queue: ReturnType<typeof fakeQueue>, record = vi.fn(async () => undefined)) => {
    const guard = createR1FinalDeferralGuard(record);
    return { guard, record, queue: guard.guard(queue as never) };
  };

  it('does nothing when the deferral lands, and when no final deferral was noted', async () => {
    const lands = fakeQueue(async () => 'deferred');
    const first = guarded(lands);
    first.guard.note('job-1', deferral);
    await expect(first.queue.deferClaim('job-1', 'lease', 'r1_provider_unavailable', 65)).resolves.toBe('deferred');
    expect(first.record).not.toHaveBeenCalled();

    // A job that was never noted (a non-final attempt) never records, whatever the commit does.
    const fails = fakeQueue(async () => { throw new Error('db down'); });
    const second = guarded(fails);
    await expect(second.queue.deferClaim('job-2', 'lease', 'r1_provider_unavailable', 65)).rejects.toThrow('db down');
    expect(second.record).not.toHaveBeenCalled();
  });

  it('records when the commit throws (and rethrows), and when it answers not_owned', async () => {
    const throws = fakeQueue(async () => { throw new Error('db down'); });
    const a = guarded(throws);
    a.guard.note('job-1', deferral);
    await expect(a.queue.deferClaim('job-1', 'lease', 'r1_provider_unavailable', 65)).rejects.toThrow('db down');
    expect(a.record).toHaveBeenCalledExactlyOnceWith(deferral);

    const lost = fakeQueue(async () => 'not_owned');
    const b = guarded(lost);
    b.guard.note('job-1', deferral);
    await expect(b.queue.deferClaim('job-1', 'lease', 'r1_provider_unavailable', 65)).resolves.toBe('not_owned');
    expect(b.record).toHaveBeenCalledExactlyOnceWith(deferral);
  });

  it('records once per noted deferral and forgets it: the next commit of that job id is not covered', async () => {
    const lost = fakeQueue(async () => 'not_owned');
    const { guard, queue, record } = guarded(lost);
    guard.note('job-1', deferral);
    await queue.deferClaim('job-1', 'lease', 'r1_provider_unavailable', 65);
    await queue.deferClaim('job-1', 'lease', 'r1_provider_unavailable', 65);
    expect(record).toHaveBeenCalledTimes(1);
  });

  it('is best effort: a failing record never changes what the runner sees', async () => {
    const lost = fakeQueue(async () => 'not_owned');
    const { guard, queue } = guarded(lost, vi.fn(async () => { throw new Error('db down too'); }));
    guard.note('job-1', deferral);
    await expect(queue.deferClaim('job-1', 'lease', 'r1_provider_unavailable', 65)).resolves.toBe('not_owned');
    const throws = fakeQueue(async () => { throw new Error('db down'); });
    const other = guarded(throws, vi.fn(async () => { throw new Error('db down too'); }));
    other.guard.note('job-1', deferral);
    // The ORIGINAL error is the one that surfaces, not the fallback's.
    await expect(other.queue.deferClaim('job-1', 'lease', 'r1_provider_unavailable', 65)).rejects.toThrow('db down');
  });

  it('passes every other queue method straight through, untouched', async () => {
    const base = fakeQueue(async () => 'deferred');
    const { queue } = guarded(base);
    await queue.claim('r1.assessment', { leaseSeconds: 600, owner: 'o' });
    await queue.completeClaim('j', 'l');
    await queue.failClaim('j', 'l', 'deepseek_auth');
    await queue.heartbeat('j', 'l', { leaseSeconds: 600 });
    await queue.deferClaim('j', 'l', 'r1_provider_unavailable', 65);
    expect(base.claim).toHaveBeenCalledWith('r1.assessment', { leaseSeconds: 600, owner: 'o' });
    expect(base.completeClaim).toHaveBeenCalledWith('j', 'l');
    expect(base.failClaim).toHaveBeenCalledWith('j', 'l', 'deepseek_auth');
    expect(base.heartbeat).toHaveBeenCalledWith('j', 'l', { leaseSeconds: 600 });
    expect(base.deferClaim).toHaveBeenCalledWith('j', 'l', 'r1_provider_unavailable', 65);
  });
});

describe('DeepSeek HTTP status codes through the real runtime', () => {
  /** One claim of a fresh job whose model call fails with `error`. */
  async function runOnce(error: Error, maxAttempts: number) {
    const db = createFakeDb(tablesWithInterview(), happyRpc());
    const queue = makeQueue();
    const queued = await queue.enqueue(R1_ASSESSMENT_QUEUE, { session_id: SESSION_ID }, { maxAttempts });
    const infer = vi.fn(async () => { throw error; });
    const runtime = createR1Runtime({ config: ENABLED, client: db.client as never, queue, infer })!;
    await runtime.tickAll();
    await runtime.runner.stop();
    return { queue, db, id: queued.id, snapshot: () => runtime.snapshot() };
  }

  it('402 is NOT deferred: it counts the attempt and records the balance code, with no placeholder yet', async () => {
    const { queue, db, id } = await runOnce(new DeepseekError('protocol', 402), 5);
    expect(await queue.getDlqJobs()).toHaveLength(0);
    expect(await queue.getById(id)).toMatchObject({
      status: 'delayed', attempts: 1, errorMessage: 'deepseek_insufficient_balance',
    });
    expect((await queue.getById(id))!.deferReason).toBeUndefined();
    expect(db.tables.assessments).toHaveLength(0);
  });

  it('402 on the last attempt dead-letters as deepseek_insufficient_balance, with an operator message and no key', async () => {
    process.env.DEEPSEEK_API_KEY = 'sk-test-key-must-never-appear';
    try {
      const { queue, db } = await runOnce(new DeepseekError('protocol', 402), 1);
      const dlq = await queue.getDlqJobs();
      expect(dlq).toHaveLength(1);
      expect(dlq[0]!.errorMessage).toBe('deepseek_insufficient_balance');
      expect(db.tables.assessments).toHaveLength(1);
      const row = db.tables.assessments![0]!;
      expect(row.raw.r1).toMatchObject({ outcome: 'scoring_failed', valid: false, code: 'deepseek_insufficient_balance' });
      const rationale = String(row.metric_results[0].rationale);
      expect(rationale).toMatch(/DeepSeek balance is exhausted/);
      expect(rationale).toMatch(/replayed after the top-up/);
      expect(JSON.stringify(row)).not.toContain('sk-test-key-must-never-appear');
    } finally {
      delete process.env.DEEPSEEK_API_KEY;
    }
  });

  it('401 is NOT deferred: it dead-letters as deepseek_auth on the last attempt', async () => {
    const { queue, db } = await runOnce(new DeepseekError('protocol', 401), 1);
    const dlq = await queue.getDlqJobs();
    expect(dlq).toHaveLength(1);
    expect(dlq[0]!.errorMessage).toBe('deepseek_auth');
    expect(db.tables.assessments![0]!.raw.r1).toMatchObject({ code: 'deepseek_auth' });
    expect(String(db.tables.assessments![0]!.metric_results[0].rationale)).toMatch(/rejected the API key/);
  });

  it('429 IS deferred: the attempt is refunded, nothing is dead-lettered, nothing is recorded', async () => {
    const { queue, db, id, snapshot } = await runOnce(new DeepseekError('protocol', 429), 1);
    expect(await queue.getDlqJobs()).toHaveLength(0);
    expect(await queue.getById(id)).toMatchObject({
      status: 'delayed', attempts: 0, deferReason: R1_PROVIDER_DEFER_REASON,
    });
    expect(db.tables.assessments).toHaveLength(0);
    expect(snapshot().jobEvents.deferred).toBe(1);
  });

  it('a 5xx IS deferred too', async () => {
    const { queue, db, id } = await runOnce(new DeepseekError('protocol', 503), 1);
    expect(await queue.getDlqJobs()).toHaveLength(0);
    expect(await queue.getById(id)).toMatchObject({ status: 'delayed', attempts: 0 });
    expect(db.tables.assessments).toHaveLength(0);
  });

  it('any other status is a plain failure carrying its status', async () => {
    const { queue } = await runOnce(new DeepseekError('protocol', 422), 1);
    expect((await queue.getDlqJobs())[0]!.errorMessage).toBe('deepseek_http_422');
  });
});

describe('structural fences (plan 9, fence 3)', () => {
  const read = (relative: string) => readFileSync(path.join(src, relative), 'utf8').replace(/\r\n/g, '\n');

  it('the phone runtime handler set is exactly {phone.dial, phone.assessment}', () => {
    const runtime = read('lib/phone-runtime/runtime.ts');
    const start = runtime.indexOf('handlers: {');
    expect(start).toBeGreaterThan(0);
    const block = runtime.slice(start, runtime.indexOf('owner,', start));
    expect([...block.matchAll(/\[([A-Z_]+)\]\s*:/g)].map((match) => match[1])).toEqual([
      'PHONE_DIAL_QUEUE',
      'PHONE_ASSESSMENT_QUEUE',
    ]);
    const config = read('lib/phone-runtime/config.ts');
    expect(config).toMatch(/PHONE_DIAL_QUEUE\s*=\s*'phone\.dial'/);
    expect(config).toMatch(/PHONE_ASSESSMENT_QUEUE\s*=\s*'phone\.assessment'/);
  });

  it('no phone, recording or funnel runtime mentions R1 or registers an r1.* queue', () => {
    for (const file of [
      'lib/phone-runtime/runtime.ts',
      'lib/phone-runtime/assessment-handler.ts',
      'lib/phone-runtime/config.ts',
      'lib/recording/runtime.ts',
      'lib/funnel/runtime.ts',
    ]) {
      const text = read(file);
      expect(text, file).not.toMatch(/lib\/r1|\.\/r1\/|\.\.\/r1\/|r1\.assessment|r1\.recording|r1\.sweep|createR1Runtime/);
    }
  });

  it('the R1 runtime registers the assessment handler on one runner and the recording lane (finalize, erase, sweep) on the other, never a phone queue name', () => {
    const runtime = read('lib/r1/runtime.ts');
    // Every `handlers: { ... owner,` block: the assessment runner first, the r1-storage runner second.
    const blocks: string[][] = [];
    for (let at = runtime.indexOf('handlers: {'); at !== -1; at = runtime.indexOf('handlers: {', at + 1)) {
      const block = runtime.slice(at, runtime.indexOf('owner', at));
      blocks.push([...block.matchAll(/\[([A-Za-z0-9_]+)\]\s*:/g)].map((match) => match[1]!));
    }
    expect(blocks).toEqual([['R1_ASSESSMENT_QUEUE'], ['R1_RECORDING_FINALIZE_QUEUE', 'R1_RECORDING_ERASE_QUEUE', 'R1_SWEEP_QUEUE']]);
    // Code only: the header comment names the phone handlers to explain what R1 must not join.
    const code = runtime.replace(/\/\*[\s\S]*?\*\//g, '').replace(/^\s*\/\/.*$/gm, '');
    expect(code).not.toMatch(/phone\.|PHONE_|phone-runtime/);
    expect(R1_ASSESSMENT_QUEUE).toBe('r1.assessment');
  });

  it('index.ts builds the R1 runtime in its own try/catch, additive and independent', () => {
    const index = read('index.ts');
    expect(index).toMatch(/let r1Runtime: R1RuntimeHandle \| null = null;\ntry \{\n  r1Runtime = createR1Runtime\(\);\n\} catch \{/);
    expect(index).toContain("error_category: 'r1_runtime_start_failed'");
    expect(index).toContain('r1Runtime.scheduler.start();');
    expect(index).toContain('await r1Runtime.stop();');
  });

  it('the 0116 trigger enqueues the queue name the handler is registered for', () => {
    const migration = readFileSync(path.resolve(here, '../../../supabase/migrations/0116_r1_shared_session_fields.sql'), 'utf8');
    expect(migration).toContain(`'${R1_ASSESSMENT_QUEUE}'`);
    expect(migration).toContain("max_attempts");
  });
});

describe('M034 S09: the Meet scorecard-ready hook (the assessment handler onResult)', () => {
  const FORM_ID = '7f000000-0000-4000-8000-00000000f0a1';
  /** An enabled Meet config: the webhook secret is built at run time, never a secret-shaped literal. */
  const MEET_ON = getR1MeetConfig({
    R1_MEET_ENABLED: 'true',
    RECALL_API_KEY: FAKE_RECALL_API_KEY,
    RECALL_WEBHOOK_SECRET: 'whsec' + '_' + Buffer.alloc(32, 7).toString('base64'),
    R1_MEET_ASHBY_DEX_USER_ID: '7f000000-0000-4000-8000-0000000000d1',
    R1_MEET_SERVICE_USER_ID: STAFF_USER_ID,
    WEB_ORIGIN: WEB_ORIGIN_FIXTURE,
  });
  const FIXED_NOW = Date.parse('2026-10-06T10:00:00Z');

  afterEach(() => {
    vi.unstubAllEnvs();
  });

  /**
   * The R1 fake names an inserted row `assessments-<n>`; a real assessment id is a UUID. This client
   * gives each inserted assessment a UUID, so the hook's id gate is not what stops it.
   */
  function withUuidAssessments(db: FakeDb): FakeDb['client'] {
    let next = 0;
    const withId = (row: Record<string, unknown>) => ({
      id: `7f000000-0000-4000-8000-${(0xa000 + (next += 1)).toString(16).padStart(12, '0')}`,
      ...row,
    });
    return {
      ...db.client,
      from: (table: string) => {
        const query = db.client.from(table);
        if (table === 'assessments') {
          const insert = query.insert;
          query.insert = (value: Record<string, unknown> | Array<Record<string, unknown>>) =>
            insert(Array.isArray(value) ? value.map(withId) : withId(value));
        }
        return query;
      },
    };
  }

  async function scoreOne(options: {
    readonly hook?: (result: unknown) => void;
    readonly meetOn?: boolean;
    readonly tickAll?: boolean;
  }): Promise<FakeDb> {
    const db = createFakeDb(tablesWithInterview(), happyRpc());
    const queue = makeQueue();
    await queue.enqueue(R1_ASSESSMENT_QUEUE, { session_id: SESSION_ID });
    const infer = vi.fn(async () => modelAnswer(rows, allScores(3)));
    const runtime = createR1Runtime({
      config: ENABLED,
      client: withUuidAssessments(db) as never,
      queue,
      infer,
      now: () => new Date(FIXED_NOW),
      ...(options.meetOn === true ? { meetConfig: () => MEET_ON } : {}),
      ...(options.hook === undefined ? {} : { meetScorecardHook: options.hook }),
    })!;
    if (options.tickAll === false) await runtime.runner.tick();
    else await runtime.tickAll();
    await runtime.runner.stop();
    if (runtime.meetLane !== null) await runtime.meetLane.stop();
    // The hook is fire-and-forget: let anything it started settle before the calls are compared.
    await new Promise((resolve) => setTimeout(resolve, 10));
    expect(db.tables.assessments).toHaveLength(1);
    return db;
  }

  it('hands the assessment handler an onResult that calls the seam with the result', async () => {
    const hook = vi.fn();
    const db = await scoreOne({ hook });
    expect(hook).toHaveBeenCalledTimes(1);
    const result = hook.mock.calls[0]![0] as Record<string, unknown>;
    expect(result).toMatchObject({ sessionId: SESSION_ID, roundId: ROUND_ID, attach: 'ok', reused: false });
    expect(result.assessmentId).toBe(db.tables.assessments![0]!.id);
  });

  it('with the shipped defaults (Meet off) scoring makes exactly the calls a no-op hook makes', async () => {
    vi.stubEnv('R1_MEET_ENABLED', '');
    // The feedback setting is ON, so Meet being off is the only thing that keeps the hook silent.
    vi.stubEnv('R1_MEET_ASHBY_FEEDBACK_FORM_ID', FORM_ID);
    expect(getR1MeetConfig().status).toBe('disabled');
    expect(getR1MeetFeedbackConfig().status).toBe('on');
    const fetchSpy = vi.spyOn(globalThis, 'fetch');

    const shipped = await scoreOne({});
    const noop = await scoreOne({ hook: () => {} });
    expect(shipped.fromCalls).toEqual(noop.fromCalls);
    expect(shipped.rpcCalls.map((call) => call.fn)).toEqual(noop.rpcCalls.map((call) => call.fn));
    for (const table of ['r1_meet_bookings', 'r1_meet_receipts']) expect(shipped.fromCalls).not.toContain(table);
    expect(shipped.rpcCalls.map((call) => call.fn)).not.toContain('r1_meet_record_receipt');
    expect(fetchSpy).not.toHaveBeenCalled();
    fetchSpy.mockRestore();
  });

  it('control: with Meet on, the shipped hook makes exactly ONE extra read (the booking of the session), and no RPC', async () => {
    vi.stubEnv('R1_MEET_ASHBY_FEEDBACK_FORM_ID', FORM_ID);
    expect(MEET_ON.status).toBe('enabled');
    // The assessment runner alone: the lane's own maintenance would read bookings too.
    const shipped = await scoreOne({ meetOn: true, tickAll: false });
    const noop = await scoreOne({ meetOn: true, tickAll: false, hook: () => {} });
    expect(shipped.fromCalls).toEqual([...noop.fromCalls, 'r1_meet_bookings']);
    // No booking is bound to this browser session: nothing is recorded.
    expect(shipped.rpcCalls.map((call) => call.fn)).toEqual(noop.rpcCalls.map((call) => call.fn));
  });
});
