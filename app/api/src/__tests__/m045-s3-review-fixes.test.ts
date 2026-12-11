/**
 * M045 S3, review fixes (pull request #568). Owner rules that decide them:
 * nothing may raise the database request rate or connections above today's
 * peak; imports should be realtime; the phone flow does not change without his
 * word. Pinned here:
 *  1. drain does not raise the claim rate: a defer-at-once backlog claims no
 *     more than a legacy tick; cheap jobs respect the minimum gap; the process
 *     ceiling holds; caps hold under races; no claim after stop begins;
 *  2. PHONE_WAKE_MODE (default off) keeps phone timing exactly today's with
 *     Ashby wakes on; when on, the per-source gaps hold;
 *  3. a rate-limited wake is deferred to one trailing wake (see also the bus
 *     tests); an authenticated reconcile wake is never held;
 *  4. the ingestion gate's log line is throttled under drain;
 *  5. limiter lanes: interactive first, bulk never starved, an interactive
 *     call waits at most about two token intervals;
 *  6. the boot line and unrecognised switch values;
 *  7. the Ashby webhook route answers byte-identically with wakes on.
 */

import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import express from 'express';
import request from 'supertest';
import { createHmac } from 'node:crypto';
import { Queue } from '../lib/queue/index.js';
import { MemoryAdapter } from '../lib/queue/memory-adapter.js';
import {
  createDrainPassCeiling,
  createQueueRunner,
  queueDrainMinGapMs,
  DRAIN_PASSES_PER_SECOND,
  type QueueHandler,
} from '../lib/queue/runner.js';
import { createLoopScheduler, type SchedulerLoopConfig } from '../lib/scheduler.js';
import { registerWake, resetWakeBusForTests, wake, wakeSubscriberCount } from '../lib/wake-bus.js';
import { phoneLoopWiring } from '../lib/phone-runtime/runtime.js';
import {
  admissionLogThrottle,
  ASHBY_BULK_QUEUES,
  inBulkLane,
} from '../integrations/ashby/runtime-workers.js';
import { currentAshbyLane } from '../integrations/ashby/request-lane.js';
import {
  BULK_AFTER_INTERACTIVE_GRANTS,
  createAshbyRateLimiter,
} from '../integrations/ashby/client.js';
import { loadAshbyDrainConfig } from '../integrations/ashby/config.js';
import { describeSchedulerModes, logSchedulerModes } from '../lib/scheduler-modes.js';
import { createAshbyWebhookRouter } from '../routes/ashby-webhook.js';
import type { ReceiptStore, ReceiptOutcome } from '../integrations/ashby/ports.js';

const SIGNAL = 'ashby.signal';
const IMPORT = 'ashby.import';

const ENV_KEYS = ['LOOP_WAKE_MODE', 'PHONE_WAKE_MODE', 'QUEUE_DRAIN_MODE', 'SCHEDULER_INTERVAL_MODE', 'QUEUE_DRAIN_MIN_GAP_MS'] as const;
const savedEnv: Record<string, string | undefined> = {};
beforeEach(() => {
  for (const k of ENV_KEYS) { savedEnv[k] = process.env[k]; delete process.env[k]; }
  resetWakeBusForTests();
});
afterEach(() => {
  for (const k of ENV_KEYS) {
    if (savedEnv[k] === undefined) delete process.env[k]; else process.env[k] = savedEnv[k];
  }
  resetWakeBusForTests();
});

async function settle(turns = 300): Promise<void> {
  for (let i = 0; i < turns; i++) await Promise.resolve();
}

function makeQueue() {
  const iso = '2026-12-09T05:00:00.000Z';
  const clock = (): string => iso;
  const queue = new Queue(new MemoryAdapter({ clock }), { clock });
  const claims: Array<{ name: string; at: number }> = [];
  let at = 0;
  const counted = {
    claim: <T = unknown>(name: string, o?: Parameters<Queue['claim']>[1]) => { claims.push({ name, at }); return queue.claim<T>(name, o); },
    completeClaim: queue.completeClaim.bind(queue),
    failClaim: queue.failClaim.bind(queue),
    heartbeat: queue.heartbeat.bind(queue),
    deferClaim: queue.deferClaim.bind(queue),
  };
  return { queue, counted, claims, setAt: (ms: number) => { at = ms; } };
}

const NO_CEILING = { reserve: (t: number) => t };

// ── 1. Drain does not raise the database rate ──────────────────────────────

describe('drain: database request rate', () => {
  it('a backlog whose handler defers at once: one drain tick claims no more than one legacy tick, and nothing after', async () => {
    const defer: QueueHandler = async () => ({ outcome: 'defer', reasonCode: 'scanner_not_ready', delaySeconds: 60 });
    const claimsFor = async (drain: boolean) => {
      const q = makeQueue();
      for (let i = 0; i < 50; i++) await q.queue.enqueue(SIGNAL, { i });
      const runner = createQueueRunner({
        queue: q.counted, handlers: { [SIGNAL]: defer }, owner: 'w', leaseSeconds: 30, pollMs: 5_000, concurrency: 2,
        ...(drain ? { drain: { sleep: async () => {}, passCeiling: NO_CEILING } } : {}),
      });
      await runner.tick();
      await settle();
      const n = q.claims.length;
      await settle();
      expect(q.claims.length).toBe(n); // deferred jobs request no pass
      await runner.stop();
      return n;
    };
    const legacy = await claimsFor(false);
    const drained = await claimsFor(true);
    expect(drained).toBeLessThanOrEqual(legacy);
    expect(drained).toBe(2);
  });

  it('cheap jobs back to back: passes of one runner are at least the minimum gap apart', async () => {
    const q = makeQueue();
    for (let i = 0; i < 20; i++) await q.queue.enqueue(SIGNAL, { i });
    let now = 0;
    const runner = createQueueRunner({
      queue: q.counted, handlers: { [SIGNAL]: async () => {} }, owner: 'w', leaseSeconds: 30, pollMs: 5_000,
      concurrency: 2, now: () => now,
      drain: { minGapMs: 300, passCeiling: NO_CEILING, sleep: async (ms) => { now += ms; q.setAt(now); } },
    });
    await runner.tick();
    await settle(3_000);
    expect(q.claims.filter((c) => c.name === SIGNAL).length).toBeGreaterThanOrEqual(20);
    const times = [...new Set(q.claims.map((c) => c.at))].sort((a, b) => a - b);
    for (let i = 1; i < times.length; i++) expect(times[i]! - times[i - 1]!).toBeGreaterThanOrEqual(300);
    // 20 jobs, 2 a pass: about 10 passes, so about 3 s instead of 20 back-to-back claims at once.
    expect(times.at(-1)!).toBeGreaterThanOrEqual(9 * 300);
    await runner.stop();
  });

  it('QUEUE_DRAIN_MIN_GAP_MS: default 300, clamped to [100, 5000]', () => {
    expect(queueDrainMinGapMs({})).toBe(300);
    expect(queueDrainMinGapMs({ QUEUE_DRAIN_MIN_GAP_MS: '1000' })).toBe(1_000);
    expect(queueDrainMinGapMs({ QUEUE_DRAIN_MIN_GAP_MS: '5' })).toBe(100);
    expect(queueDrainMinGapMs({ QUEUE_DRAIN_MIN_GAP_MS: '999999' })).toBe(5_000);
    expect(queueDrainMinGapMs({ QUEUE_DRAIN_MIN_GAP_MS: 'fast' })).toBe(300);
  });

  it('the process ceiling: at most 6 passes in any second, excess reserved later (never dropped)', () => {
    expect(DRAIN_PASSES_PER_SECOND).toBe(6);
    const c = createDrainPassCeiling();
    const at = Array.from({ length: 13 }, () => c.reserve(0));
    expect(at).toEqual([0, 0, 0, 0, 0, 0, 1_000, 1_000, 1_000, 1_000, 1_000, 1_000, 2_000]);
  });

  it('two runners sharing the ceiling never run more than 6 passes in a second', async () => {
    const ceiling = createDrainPassCeiling();
    const starts: number[] = [];
    const recording = { reserve: (t: number) => { const at = ceiling.reserve(t); starts.push(at); return at; } };
    let now = 0;
    const runners = [1, 2].map((m) => {
      const q = makeQueue();
      return { q, runner: createQueueRunner({
        queue: q.counted, handlers: { [SIGNAL]: async () => {} }, owner: `m${m}`, leaseSeconds: 30, pollMs: 5_000,
        concurrency: 1, now: () => now,
        drain: { minGapMs: 100, passCeiling: recording, sleep: async (ms) => { now = Math.max(now, now + ms); } },
      }) };
    });
    for (const { q } of runners) for (let i = 0; i < 30; i++) await q.queue.enqueue(SIGNAL, { i });
    await Promise.all(runners.map(({ runner }) => runner.tick()));
    await settle(5_000);
    const sorted = [...starts].sort((a, b) => a - b);
    for (let i = 6; i < sorted.length; i++) expect(sorted[i]! - sorted[i - 6]!).toBeGreaterThanOrEqual(1_000);
    for (const { runner } of runners) await runner.stop();
  });

  it('under racing ticks and settles the total and every per-queue cap hold', async () => {
    const q = makeQueue();
    for (let i = 0; i < 30; i++) { await q.queue.enqueue(SIGNAL, { i }); await q.queue.enqueue(IMPORT, { i }); }
    const inFlight = new Map<string, number>();
    const peak = new Map<string, number>();
    let total = 0;
    let peakTotal = 0;
    const held: Array<() => void> = [];
    const h = (name: string): QueueHandler => async () => {
      inFlight.set(name, (inFlight.get(name) ?? 0) + 1);
      total += 1;
      peak.set(name, Math.max(peak.get(name) ?? 0, inFlight.get(name)!));
      peakTotal = Math.max(peakTotal, total);
      await new Promise<void>((r) => held.push(r));
      inFlight.set(name, inFlight.get(name)! - 1);
      total -= 1;
    };
    const runner = createQueueRunner({
      queue: q.counted, handlers: { [SIGNAL]: h(SIGNAL), [IMPORT]: h(IMPORT) }, owner: 'w', leaseSeconds: 30,
      pollMs: 5_000, concurrency: 3,
      drain: { perQueueConcurrency: { [SIGNAL]: 2, [IMPORT]: 1 }, sleep: async () => {}, passCeiling: NO_CEILING },
    });
    let seed = 7;
    const rnd = () => { seed = (seed * 1103515245 + 12345) % 2147483648; return seed / 2147483648; };
    for (let step = 0; step < 200; step++) {
      void runner.tick(); // a racing scheduler tick
      if (held.length > 0) held.splice(Math.floor(rnd() * held.length), 1)[0]!();
      await settle(30);
    }
    expect(peakTotal).toBeLessThanOrEqual(3);
    expect(peak.get(SIGNAL) ?? 0).toBeLessThanOrEqual(2);
    expect(peak.get(IMPORT) ?? 0).toBeLessThanOrEqual(1);
    while (held.length > 0) { held.shift()!(); await settle(30); }
    await runner.stop();
  });

  it('no claim after stop begins, even with a pass waiting in the gap', async () => {
    const q = makeQueue();
    for (let i = 0; i < 6; i++) await q.queue.enqueue(SIGNAL, { i });
    let release!: () => void;
    const gapOver = new Promise<void>((r) => { release = r; });
    let sleeps = 0;
    const runner = createQueueRunner({
      queue: q.counted, handlers: { [SIGNAL]: async () => {} }, owner: 'w', leaseSeconds: 30, pollMs: 5_000,
      concurrency: 2,
      drain: { passCeiling: NO_CEILING, sleep: async () => { sleeps += 1; await gapOver; } },
    });
    await runner.tick(); // first pass (no earlier pass: no gap) claims 2; they complete and request a pass
    await settle();
    expect(sleeps).toBe(1); // that pass is waiting in the gap
    const claimsAtStop = q.claims.length;
    const stopping = runner.stop();
    release();
    await stopping;
    await settle();
    expect(q.claims.length).toBe(claimsAtStop);
  });
});

// ── 2. Phone wakes have their own switch ───────────────────────────────────

describe('PHONE_WAKE_MODE', () => {
  function phoneRun(opts: { storm: boolean }) {
    let t = 0;
    let seq = 0;
    const pending = new Map<number, { fn: () => void; at: number }>();
    const armed: number[] = [];
    let seed = 3;
    const s = createLoopScheduler({
      intervalMode: 'honor',
      loops: phoneLoopWiring([{ name: 'phone-due', intervalMs: 15_000, tick: async () => true }]),
      setTimer: (fn, ms) => { const id = ++seq; pending.set(id, { fn, at: t + ms }); armed.push(ms); const handle = { id, unref: () => {} }; return handle; },
      clearTimer: (h) => { pending.delete((h as { id: number }).id); },
      now: () => t,
      random: () => { seed = (seed * 48271) % 2147483647; return seed / 2147483647; },
    });
    return {
      s, armed,
      async run(ms: number) {
        const end = t + ms;
        while (t < end) {
          if (opts.storm) { wake('phone:due', 'call_ended'); wake('phone:due', 'engagement_ensured'); }
          t += 100;
          for (const [id, e] of [...pending]) if (e.at <= t) { pending.delete(id); e.fn(); await settle(20); }
        }
      },
    };
  }

  it('Ashby wakes on + phone wakes unset: no phone loop subscribes and the due loop arms exactly the legacy delays', async () => {
    process.env.LOOP_WAKE_MODE = 'on';
    const quiet = phoneRun({ storm: false });
    quiet.s.start();
    await quiet.run(120_000);
    await quiet.s.stop();
    const stormed = phoneRun({ storm: true });
    stormed.s.start();
    expect(wakeSubscriberCount('phone:due')).toBe(0);
    expect(wake('phone:due', 'call_ended')).toBe(false);
    await stormed.run(120_000);
    await stormed.s.stop();
    expect(stormed.armed).toEqual(quiet.armed);
  });

  it('phone wakes on: an import wakes the due pass at most once per 7.5 s, an ended call at most once per 2 s', () => {
    process.env.LOOP_WAKE_MODE = 'on';
    process.env.PHONE_WAKE_MODE = 'on';
    let t = 0;
    const timers: Array<{ fn: () => void; at: number }> = [];
    resetWakeBusForTests(() => t, {
      setTimer: (fn, ms) => { const h = { fn, at: t + ms }; timers.push(h); return h; },
      clearTimer: () => {},
    });
    const deliveries: number[] = [];
    registerWake('phone:due', () => deliveries.push(t));
    for (; t <= 30_000; t += 100) {
      for (const h of [...timers]) if (h.at <= t) { timers.splice(timers.indexOf(h), 1); h.fn(); }
      wake('phone:due', 'engagement_ensured');
    }
    for (let i = 1; i < deliveries.length; i++) expect(deliveries[i]! - deliveries[i - 1]!).toBeGreaterThanOrEqual(7_500);
    expect(deliveries.length).toBe(5); // 0, 7.5, 15, 22.5, 30 s
  });
});

// ── 4. Ingestion gate log under drain ──────────────────────────────────────

describe('ingestion gate log throttle (drain only)', () => {
  it('logs on a change of state and at most once a minute, with the passes suppressed in between', () => {
    let t = 0;
    const log = admissionLogThrottle(() => t);
    expect(log(null)).toBeNull(); // admitted, never refused: nothing to say
    expect(log('scanner_signatures_stale')).toEqual({ error_category: 'ashby_ingestion_not_admitted', error_type: 'scanner_signatures_stale', status: 0 });
    for (let i = 0; i < 100; i++) { t += 500; expect(log('scanner_signatures_stale')).toBeNull(); } // 50 s
    t += 10_000;
    expect(log('scanner_signatures_stale')).toEqual({ error_category: 'ashby_ingestion_not_admitted', error_type: 'scanner_signatures_stale', status: 100 });
    t += 1_000;
    expect(log('scanner_timeout')).toEqual({ error_category: 'ashby_ingestion_not_admitted', error_type: 'scanner_timeout', status: 0 });
    t += 1_000;
    expect(log('scanner_timeout')).toBeNull();
    expect(log(null)).toEqual({ error_category: 'ashby_ingestion_admitted_again', error_type: 'scanner_timeout', status: 1 });
    expect(log(null)).toBeNull();
  });
});

// ── 5. Limiter lanes ───────────────────────────────────────────────────────

describe('Ashby limiter lanes', () => {
  function clocked(rate: number) {
    let t = 0;
    // The fake sleep yields BEFORE it moves the clock, so a granted caller's
    // continuation reads the time it was granted at, not the next wait's end.
    const limiter = createAshbyRateLimiter({ ratePerSec: rate, burst: 1, now: () => t, sleep: async (ms) => { await Promise.resolve(); t += ms; } });
    return { limiter, now: () => t };
  }

  it('serves interactive waiters before bulk ones', async () => {
    const { limiter } = clocked(10);
    const order: string[] = [];
    const go = (name: string, lane: 'interactive' | 'bulk') => limiter.acquire(lane).then(() => { order.push(name); });
    await Promise.all([go('b1', 'bulk'), go('b2', 'bulk'), go('b3', 'bulk'), go('i1', 'interactive'), go('i2', 'interactive')]);
    expect(order).toEqual(['b1', 'i1', 'i2', 'b2', 'b3']); // b1 took the free token at once
  });

  it('never starves bulk: a waiting bulk request goes after a bounded run of interactive grants', async () => {
    const { limiter } = clocked(50);
    const order: string[] = [];
    const go = (name: string, lane: 'interactive' | 'bulk') => limiter.acquire(lane).then(() => { order.push(name); });
    const all = [go('first', 'interactive'), go('bulk', 'bulk')];
    for (let i = 0; i < 12; i++) all.push(go(`i${i}`, 'interactive'));
    await Promise.all(all);
    expect(order.indexOf('bulk')).toBe(1 + BULK_AFTER_INTERACTIVE_GRANTS);
  });

  it('a bulk request that waited 2 s goes next whatever is waiting', async () => {
    const { limiter, now } = clocked(1);
    let bulkAt = -1;
    const all = [limiter.acquire('interactive'), limiter.acquire('bulk').then(() => { bulkAt = now(); })];
    for (let i = 0; i < 3; i++) all.push(limiter.acquire('interactive'));
    await Promise.all(all);
    expect(bulkAt).toBeLessThanOrEqual(2_000); // before the interactive streak of 4 runs out at 1 a second
  });

  it('an interactive call (the booking page: 5 s send timeout) waits at most about two token intervals behind a bulk queue', async () => {
    const { limiter, now } = clocked(3);
    const bulk = Array.from({ length: 30 }, () => limiter.acquire('bulk'));
    const arrived = now();
    let grantedAt = -1;
    const interactive = limiter.acquire('interactive').then(() => { grantedAt = now(); });
    await Promise.all([...bulk, interactive]);
    expect(grantedAt - arrived).toBeLessThanOrEqual(Math.ceil((2 * 1_000) / 3) + 1);
    expect(grantedAt - arrived).toBeLessThan(5_000);
  });

  it('the bulk queues run in the bulk lane; signal stays interactive', async () => {
    expect([...ASHBY_BULK_QUEUES].sort()).toEqual(['ashby.import', 'ashby.ingestion', 'ashby.profile']);
    const seen: Record<string, string> = {};
    const record = (name: string): QueueHandler => async () => { await Promise.resolve(); seen[name] = currentAshbyLane(); };
    const wrapped = inBulkLane({ [SIGNAL]: record(SIGNAL), [IMPORT]: record(IMPORT), 'ashby.profile': record('ashby.profile') });
    for (const [name, h] of Object.entries(wrapped)) await h({ name } as never);
    expect(seen).toEqual({ [SIGNAL]: 'interactive', [IMPORT]: 'bulk', 'ashby.profile': 'bulk' });
    expect(currentAshbyLane()).toBe('interactive');
  });
});

// ── 1c and 6. Defaults and the boot line ───────────────────────────────────

describe('drain defaults and the boot line', () => {
  it('drain total defaults to 2 (today), per-queue caps cut to it', () => {
    expect(loadAshbyDrainConfig({})).toEqual({
      totalConcurrency: 2,
      perQueue: { signal: 2, import: 2, ingestion: 1, profile: 1 },
      maxRps: 3,
    });
  });

  it('logs one line with the effective modes and knobs; an unrecognised value warns by name and means today', () => {
    expect(describeSchedulerModes({}).line).toEqual({
      error_category: 'scheduler_modes',
      error_type: 'interval_legacy.wake_off.phone_wake_off.drain_off',
      schema: 'total_2.signal_2.import_2.ingestion_1.profile_1',
      phase: 'rps_3.gap_300.passes_6',
    });
    const env = { QUEUE_DRAIN_MODE: 'true', LOOP_WAKE_MODE: '1', SCHEDULER_INTERVAL_MODE: 'HONOR', PHONE_WAKE_MODE: '' };
    const d = describeSchedulerModes(env);
    expect(d.line.error_type).toBe('interval_honor.wake_off.phone_wake_off.drain_off');
    expect(d.unrecognised.sort()).toEqual(['LOOP_WAKE_MODE', 'QUEUE_DRAIN_MODE']);
    const lines: Array<[string, Record<string, unknown>]> = [];
    const logger = {
      info: (_e: string, m: Record<string, unknown>) => { lines.push(['info', m]); },
      warn: (_e: string, m: Record<string, unknown>) => { lines.push(['warn', m]); },
    };
    logSchedulerModes(logger as never, env);
    expect(lines.filter(([lvl]) => lvl === 'warn').map(([, m]) => m)).toEqual([
      { error_category: 'scheduler_mode_unrecognised', error_type: 'LOOP_WAKE_MODE' },
      { error_category: 'scheduler_mode_unrecognised', error_type: 'QUEUE_DRAIN_MODE' },
    ]);
    expect(JSON.stringify(lines)).not.toContain('true');
  });
});

// ── 3 and 7. The Ashby webhook route with wakes on ─────────────────────────

describe('Ashby webhook route with wakes on', () => {
  const SECRET = ['s3', 'review', 'route', 'fixture', 'value', 'x'].join('-');
  const ACTIVE = { enabled: true, webhookSecretConfigured: true, webhookSecret: SECRET };
  const sign = (body: string) => 'sha256=' + createHmac('sha256', SECRET).update(Buffer.from(body, 'utf8')).digest('hex');
  const BODY = JSON.stringify({
    action: 'candidateStageChange',
    data: { application: { id: 'app_9', currentInterviewStage: { id: 'stage_ai' }, job: { id: 'job_9' } } },
  });
  function outbox(mode: 'ok' | 'throw' | 'no_work'): ReceiptStore {
    const seen = new Set<string>();
    return {
      async record(input: { webhookActionId: string }): Promise<ReceiptOutcome> {
        if (mode === 'throw') throw new Error('db down');
        const fresh = !seen.has(input.webhookActionId);
        seen.add(input.webhookActionId);
        return { status: fresh ? 'inserted' : 'duplicate', id: 'r1', enqueued: fresh && mode === 'ok', workPending: mode === 'ok' };
      },
    } as ReceiptStore;
  }
  async function exchange(mode: 'ok' | 'throw' | 'no_work', sig: string | undefined, times = 1) {
    const app = express();
    app.use('/api/integrations/ashby', createAshbyWebhookRouter({ config: ACTIVE, receipts: outbox(mode) }));
    const out: Array<{ status: number; type: string | undefined; text: string }> = [];
    for (let i = 0; i < times; i++) {
      const req = request(app).post('/api/integrations/ashby/webhook').set('Content-Type', 'application/json');
      if (sig) req.set('Ashby-Signature', sig);
      const res = await req.send(BODY);
      out.push({ status: res.status, type: res.headers['content-type'], text: res.text });
    }
    return out;
  }

  it('answers byte-identically (status, content type, body) with wakes off and on, in every branch', async () => {
    const cases: Array<['ok' | 'throw' | 'no_work', string | undefined, number]> = [
      ['ok', sign(BODY), 2], ['throw', sign(BODY), 1], ['no_work', sign(BODY), 1], ['ok', 'sha256=00', 1], ['ok', undefined, 1],
    ];
    const off = [];
    for (const [m, s, n] of cases) off.push(await exchange(m, s, n));
    process.env.LOOP_WAKE_MODE = 'on';
    const woke: string[] = [];
    registerWake('queue:ashby.signal', () => woke.push('signal'));
    registerWake('ashby:reconcile', () => woke.push('reconcile'));
    const on = [];
    for (const [m, s, n] of cases) on.push(await exchange(m, s, n));
    expect(on).toEqual(off);
    // And the wakes did happen: signal for the accepted and duplicate
    // deliveries; reconcile for the 5xx ones (at once) and the first rejection
    // (the second rejection is deferred to the end of its 30 s gap).
    expect(woke.filter((w) => w === 'signal')).toHaveLength(2);
    expect(woke.filter((w) => w === 'reconcile').length).toBeGreaterThanOrEqual(3);
  });
});
