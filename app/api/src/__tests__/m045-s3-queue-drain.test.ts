/**
 * M045 S3: burst drain of the queue runner (design 1J).
 *
 * In the 656-candidate import of 2026-12-09 each job ran for 0.4 to 3.1 s and
 * waited minutes to hours, because a tick claims up to its budget, does not
 * wait for the jobs, and the scheduler then rests before the next claim. Drain
 * mode claims again the moment a job settles. Pinned here:
 *  - it keeps claiming with no tick while there is work, and stops when a
 *    claim comes back empty;
 *  - the total and the per-queue caps hold at every instant;
 *  - the admission gate still refuses, and is asked once per queue per pass;
 *  - a throwing handler, and a throwing claim, do not stop the drain;
 *  - claim priority (signal, import, ingestion, profile) and the starvation
 *    bound (profile and ingestion progress while signals keep arriving);
 *  - stop() waits for the passes and jobs it started;
 *  - the claim-lag event;
 *  - without `drain`, one tick claims exactly what it did before.
 */

import { describe, expect, it } from 'vitest';
import { Queue } from '../lib/queue/index.js';
import { MemoryAdapter } from '../lib/queue/memory-adapter.js';
import {
  claimLagBucket,
  createQueueRunner,
  queueDrainMode,
  type QueueRunnerEvent,
} from '../lib/queue/runner.js';

/**
 * No real waiting in these functional tests: the minimum gap and the process
 * pass ceiling are pinned by their own tests (m045-s3-review-fixes.test.ts).
 */
const FAST = { sleep: async () => {}, passCeiling: { reserve: (t: number) => t } };

const SIGNAL = 'ashby.signal';
const IMPORT = 'ashby.import';
const INGESTION = 'ashby.ingestion';
const PROFILE = 'ashby.profile';

async function settle(turns = 200): Promise<void> {
  for (let i = 0; i < turns; i++) await Promise.resolve();
}

function makeQueue(startIso = '2026-12-09T05:00:00.000Z') {
  let iso = startIso;
  const clock = (): string => iso;
  const queue = new Queue(new MemoryAdapter({ clock }), { clock });
  const claims: string[] = [];
  const counted = {
    claim: <T = unknown>(name: string, o?: Parameters<Queue['claim']>[1]) => { claims.push(name); return queue.claim<T>(name, o); },
    completeClaim: queue.completeClaim.bind(queue),
    failClaim: queue.failClaim.bind(queue),
    heartbeat: queue.heartbeat.bind(queue),
    deferClaim: queue.deferClaim.bind(queue),
  };
  return {
    queue, counted, claims,
    setNow(ms: number) { iso = new Date(ms).toISOString(); },
  };
}

/** A promise whose resolution the test controls. */
function gate(): { wait: Promise<void>; open: () => void } {
  let open!: () => void;
  const wait = new Promise<void>((resolve) => { open = () => resolve(); });
  return { wait, open };
}

describe('QUEUE_DRAIN_MODE', () => {
  it('only an exact "on" turns it on', () => {
    expect(queueDrainMode({})).toBe('off');
    expect(queueDrainMode({ QUEUE_DRAIN_MODE: 'on' })).toBe('on');
    expect(queueDrainMode({ QUEUE_DRAIN_MODE: ' ON ' })).toBe('on');
    expect(queueDrainMode({ QUEUE_DRAIN_MODE: 'true' })).toBe('off');
  });
});

describe('drain mode keeps claiming while there is work', () => {
  it('one tick drains a whole backlog; without drain one tick claims only its budget', async () => {
    for (const drain of [true, false]) {
      const q = makeQueue();
      for (let i = 0; i < 12; i++) await q.queue.enqueue(SIGNAL, { i });
      const done: number[] = [];
      const runner = createQueueRunner({
        queue: q.counted,
        handlers: { [SIGNAL]: async (job) => { done.push((job.payload as { i: number }).i); } },
        owner: 'w', leaseSeconds: 30, pollMs: 5_000, concurrency: 2,
        ...(drain ? { drain: { ...FAST } } : {}),
      });
      const first = await runner.tick();
      await settle();
      if (drain) {
        expect(done).toHaveLength(12);
        // The drain ends on an empty claim (at most a couple: passes coalesce),
        // and the queue is not polled again.
        const claimsAtRest = q.claims.length;
        await settle();
        expect(q.claims.length).toBe(claimsAtRest);
        expect(q.claims.length).toBeLessThanOrEqual(12 + 3);
      } else {
        expect(first).toBe(2);
        expect(done).toHaveLength(2);
      }
      await runner.stop();
    }
  });

  it('holds the total and every per-queue cap at every instant', async () => {
    const q = makeQueue();
    for (let i = 0; i < 8; i++) {
      await q.queue.enqueue(SIGNAL, { i });
      await q.queue.enqueue(IMPORT, { i });
      await q.queue.enqueue(PROFILE, { i });
    }
    const inFlight = new Map<string, number>();
    const peaks = new Map<string, number>();
    let total = 0;
    let peakTotal = 0;
    const held: Array<() => void> = [];
    const handler = (name: string) => async () => {
      inFlight.set(name, (inFlight.get(name) ?? 0) + 1);
      total += 1;
      peaks.set(name, Math.max(peaks.get(name) ?? 0, inFlight.get(name)!));
      peakTotal = Math.max(peakTotal, total);
      const g = gate();
      held.push(g.open);
      await g.wait;
      inFlight.set(name, inFlight.get(name)! - 1);
      total -= 1;
    };
    const runner = createQueueRunner({
      queue: q.counted,
      handlers: { [SIGNAL]: handler(SIGNAL), [IMPORT]: handler(IMPORT), [PROFILE]: handler(PROFILE) },
      owner: 'w', leaseSeconds: 30, pollMs: 5_000, concurrency: 4,
      drain: {
        ...FAST,
        perQueueConcurrency: { [SIGNAL]: 2, [IMPORT]: 2, [PROFILE]: 1 },
        priority: [[SIGNAL], [IMPORT], [PROFILE]],
      },
    });
    await runner.tick();
    await settle();
    let released = 0;
    while (held.length > 0 && released < 100) {
      held.shift()!();
      released += 1;
      await settle();
    }
    expect(released).toBe(24);
    expect(peakTotal).toBe(4);
    expect(peaks.get(SIGNAL)).toBe(2);
    expect(peaks.get(IMPORT)).toBeLessThanOrEqual(2);
    expect(peaks.get(PROFILE)).toBe(1);
    expect(runner.peakInFlight()).toBe(4);
    await runner.stop();
  });

  it('the admission gate still refuses (and is asked once per queue per pass)', async () => {
    const q = makeQueue();
    for (let i = 0; i < 5; i++) {
      await q.queue.enqueue(SIGNAL, { i });
      await q.queue.enqueue(INGESTION, { i });
    }
    const gateCalls: string[] = [];
    const processed: string[] = [];
    const runner = createQueueRunner({
      queue: q.counted,
      handlers: {
        [SIGNAL]: async () => { processed.push(SIGNAL); },
        [INGESTION]: async () => { processed.push(INGESTION); },
      },
      owner: 'w', leaseSeconds: 30, pollMs: 5_000, concurrency: 2,
      shouldClaim: async (name) => { gateCalls.push(name); return name !== INGESTION; },
      drain: { ...FAST, priority: [[SIGNAL], [INGESTION]] },
    });
    await runner.tick();
    await settle();
    expect(processed.filter((p) => p === SIGNAL)).toHaveLength(5);
    expect(processed.filter((p) => p === INGESTION)).toHaveLength(0);
    expect(q.claims.filter((c) => c === INGESTION)).toHaveLength(0);
    // One gate call per queue per pass: never more ingestion asks than signal asks.
    expect(gateCalls.filter((c) => c === INGESTION).length)
      .toBeLessThanOrEqual(gateCalls.filter((c) => c === SIGNAL).length);
    await runner.stop();
  });

  it('a throwing handler fails its job under the lease and the drain goes on', async () => {
    const q = makeQueue();
    for (let i = 0; i < 6; i++) await q.queue.enqueue(SIGNAL, { i }, { maxAttempts: 1 });
    const events: QueueRunnerEvent[] = [];
    let ok = 0;
    const runner = createQueueRunner({
      queue: q.counted,
      handlers: {
        [SIGNAL]: async (job) => {
          if ((job.payload as { i: number }).i % 2 === 0) throw new Error('handler_exploded');
          ok += 1;
        },
      },
      owner: 'w', leaseSeconds: 30, pollMs: 5_000, concurrency: 2, drain: { ...FAST },
      onEvent: (e) => events.push(e),
    });
    // A failed job does not request a pass (it waits for the scheduler's
    // cadence), so drive a few ticks as the scheduler would.
    for (let k = 0; k < 6 && ok + events.filter((e) => e.kind === 'failed').length < 6; k++) {
      await runner.tick();
      await settle();
    }
    expect(ok).toBe(3);
    expect(events.filter((e) => e.kind === 'failed')).toHaveLength(3);
    expect(events.filter((e) => e.kind === 'completed')).toHaveLength(3);
    await runner.stop();
  });

  it('a claim that throws is reported and ends that queue for the pass; the other queue still drains', async () => {
    const q = makeQueue();
    for (let i = 0; i < 4; i++) await q.queue.enqueue(IMPORT, { i });
    const events: QueueRunnerEvent[] = [];
    let imported = 0;
    const broken = {
      ...q.counted,
      claim: <T = unknown>(name: string, o?: Parameters<Queue['claim']>[1]) => {
        if (name === SIGNAL) return Promise.reject(new Error('db down'));
        return q.counted.claim<T>(name, o);
      },
    };
    const runner = createQueueRunner({
      queue: broken,
      handlers: { [SIGNAL]: async () => {}, [IMPORT]: async () => { imported += 1; } },
      owner: 'w', leaseSeconds: 30, pollMs: 5_000, concurrency: 2,
      drain: { ...FAST, priority: [[SIGNAL], [IMPORT]] },
      onEvent: (e) => events.push(e),
    });
    await runner.tick();
    await settle();
    expect(imported).toBe(4);
    expect(events.some((e) => e.kind === 'poll_error' && e.code === 'claim_error')).toBe(true);
    await runner.stop();
  });
});

describe('drain order', () => {
  it('claims signal, then import, then ingestion, then profile', async () => {
    const q = makeQueue();
    // Enqueued in REVERSE priority order.
    await q.queue.enqueue(PROFILE, {});
    await q.queue.enqueue(INGESTION, {});
    await q.queue.enqueue(IMPORT, {});
    await q.queue.enqueue(SIGNAL, {});
    const order: string[] = [];
    const h = (name: string) => async () => { order.push(name); };
    const runner = createQueueRunner({
      queue: q.counted,
      // Handler declaration order deliberately differs from the priority.
      handlers: { [PROFILE]: h(PROFILE), [INGESTION]: h(INGESTION), [IMPORT]: h(IMPORT), [SIGNAL]: h(SIGNAL) },
      owner: 'w', leaseSeconds: 30, pollMs: 5_000, concurrency: 1,
      drain: { ...FAST, priority: [[SIGNAL], [IMPORT], [INGESTION], [PROFILE]] },
    });
    await runner.tick();
    await settle();
    expect(order).toEqual([SIGNAL, IMPORT, INGESTION, PROFILE]);
    await runner.stop();
  });

  it('profile and ingestion still progress while signals keep arriving (starvation bound)', async () => {
    const q = makeQueue();
    let nowMs = Date.parse('2026-12-09T05:00:00.000Z');
    await q.queue.enqueue(INGESTION, {});
    await q.queue.enqueue(PROFILE, {});
    for (let i = 0; i < 2; i++) await q.queue.enqueue(SIGNAL, { i });
    const order: string[] = [];
    let arrivals = 0;
    const runner = createQueueRunner({
      queue: q.counted,
      handlers: {
        // Every signal takes 2 s and brings another signal: a storm that
        // never ends on its own, and that could fill every slot.
        [SIGNAL]: async () => {
          order.push(SIGNAL);
          nowMs += 2_000;
          q.setNow(nowMs);
          if (arrivals < 200) { arrivals += 1; await q.queue.enqueue(SIGNAL, { a: arrivals }); }
        },
        [INGESTION]: async () => { order.push(INGESTION); },
        [PROFILE]: async () => { order.push(PROFILE); },
      },
      owner: 'w', leaseSeconds: 30, pollMs: 5_000, concurrency: 2,
      now: () => nowMs,
      drain: {
        ...FAST,
        perQueueConcurrency: { [SIGNAL]: 2, [INGESTION]: 1, [PROFILE]: 1 },
        priority: [[SIGNAL], [INGESTION], [PROFILE]],
        starvationMs: 30_000,
      },
    });
    await runner.tick();
    await settle(5_000);
    const ingestionAt = order.indexOf(INGESTION);
    const profileAt = order.indexOf(PROFILE);
    expect(ingestionAt).toBeGreaterThan(0);
    expect(profileAt).toBeGreaterThan(0);
    // Both were served long before the storm ended (200 arrivals), within
    // about 30 s of fake time (15 signals at 2 s) plus one slot turnover.
    expect(ingestionAt).toBeLessThan(40);
    expect(profileAt).toBeLessThan(40);
    await runner.stop();
  });
});

describe('stop and the claim-lag line', () => {
  it('stop() waits for in-flight jobs; nothing is claimed after it', async () => {
    const q = makeQueue();
    for (let i = 0; i < 6; i++) await q.queue.enqueue(SIGNAL, { i });
    const g = gate();
    let finished = 0;
    const runner = createQueueRunner({
      queue: q.counted,
      handlers: { [SIGNAL]: async () => { await g.wait; finished += 1; } },
      owner: 'w', leaseSeconds: 30, pollMs: 5_000, concurrency: 2, drain: { ...FAST },
    });
    await runner.tick();
    await settle();
    expect(runner.inFlight()).toBe(2);
    const stopping = runner.stop();
    const claimsAtStop = q.claims.length;
    g.open();
    await stopping;
    expect(finished).toBe(2);
    expect(runner.inFlight()).toBe(0);
    await settle();
    expect(q.claims.length).toBe(claimsAtStop);
    expect(await runner.tick()).toBe(0);
  });

  it('emits one claim_lag event per claim, in whole seconds since the job became claimable (both modes)', async () => {
    for (const drain of [true, false]) {
      const q = makeQueue('2026-12-09T05:00:00.000Z');
      await q.queue.enqueue(SIGNAL, {});
      await q.queue.enqueue(SIGNAL, {});
      const events: QueueRunnerEvent[] = [];
      const nowMs = Date.parse('2026-12-09T05:03:06.700Z');
      q.setNow(nowMs);
      const runner = createQueueRunner({
        queue: q.counted,
        handlers: { [SIGNAL]: async () => {} },
        owner: 'w', leaseSeconds: 30, pollMs: 5_000, concurrency: 2,
        now: () => nowMs,
        reportClaimLag: true,
        ...(drain ? { drain: { ...FAST } } : {}),
        onEvent: (e) => events.push(e),
      });
      await runner.tick();
      await settle();
      const lags = events.filter((e) => e.kind === 'claim_lag');
      expect(lags).toHaveLength(2);
      for (const e of lags) {
        expect(e.queueName).toBe(SIGNAL);
        expect(e.lagSec).toBe(186);
        expect(Object.keys(e).sort()).toEqual(['kind', 'lagSec', 'queueName']);
      }
      await runner.stop();
    }
  });

  it('emits no claim_lag event unless asked', async () => {
    const q = makeQueue();
    await q.queue.enqueue(SIGNAL, {});
    const events: QueueRunnerEvent[] = [];
    const runner = createQueueRunner({
      queue: q.counted, handlers: { [SIGNAL]: async () => {} },
      owner: 'w', leaseSeconds: 30, pollMs: 5_000, onEvent: (e) => events.push(e),
    });
    await runner.tick();
    await settle();
    expect(events.some((e) => e.kind === 'claim_lag')).toBe(false);
    await runner.stop();
  });

  it('buckets the lag for the log line', () => {
    expect(claimLagBucket(0)).toBe('lt_1s');
    expect(claimLagBucket(3)).toBe('s1_5');
    expect(claimLagBucket(29)).toBe('s5_30');
    expect(claimLagBucket(186)).toBe('m2_10');
    expect(claimLagBucket(687)).toBe('m10_60');
    expect(claimLagBucket(14_041)).toBe('h1_plus');
    expect(claimLagBucket(Number.NaN)).toBe('lt_1s');
  });
});
