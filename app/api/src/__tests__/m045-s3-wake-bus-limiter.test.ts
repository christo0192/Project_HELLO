/**
 * M045 S3: the wake bus, Queue.enqueue's wake, the Ashby loop wiring, the
 * drain knobs and the process-wide Ashby request limiter (design 1B, 1J).
 */

import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  WAKE_KEYS,
  WAKE_QUEUE_NAMES,
  WAKE_MIN_GAP_MS,
  isWakeKey,
  loopWakeMode,
  queueWakeKey,
  registerWake,
  resetWakeBusForTests,
  wake,
  wakeQueue,
} from '../lib/wake-bus.js';
import { Queue } from '../lib/queue/index.js';
import { MemoryAdapter } from '../lib/queue/memory-adapter.js';
import { ASHBY_SIGNAL_QUEUE, ASHBY_IMPORT_QUEUE } from '../integrations/ashby/signal-worker.js';
import {
  ASHBY_INGESTION_QUEUE,
  ASHBY_PROFILE_QUEUE,
  ASHBY_PROGRESS_LOOP,
  ashbyLoopWiring,
} from '../integrations/ashby/runtime-workers.js';
import { CANDIDATE_QUESTIONS_QUEUE } from '../lib/candidate-question-jobs.js';
import { QUESTION_PARTS_QUEUE } from '../lib/question-parts-jobs.js';
import { PHONE_DIAL_QUEUE } from '../lib/phone-runtime/config.js';
import { ASHBY_DRAIN_BOUNDS, loadAshbyDrainConfig } from '../integrations/ashby/config.js';
import {
  AshbyClient,
  createAshbyRateLimiter,
  processAshbyRateLimiter,
  resetProcessAshbyRateLimiterForTests,
  type AshbyRateLimiter,
  type AshbyTransport,
  type AshbyTransportResponse,
} from '../integrations/ashby/client.js';
import type { SchedulerLoopConfig } from '../lib/scheduler.js';

const ENV_KEYS = ['LOOP_WAKE_MODE', 'PHONE_WAKE_MODE', 'QUEUE_DRAIN_MODE', 'ASHBY_MAX_RPS'] as const;
const savedEnv: Record<string, string | undefined> = {};
beforeEach(() => {
  for (const k of ENV_KEYS) { savedEnv[k] = process.env[k]; delete process.env[k]; }
  resetWakeBusForTests();
  resetProcessAshbyRateLimiterForTests();
});
afterEach(() => {
  for (const k of ENV_KEYS) {
    if (savedEnv[k] === undefined) delete process.env[k]; else process.env[k] = savedEnv[k];
  }
  resetWakeBusForTests();
  resetProcessAshbyRateLimiterForTests();
});

// ── The bus ────────────────────────────────────────────────────────────────

describe('wake bus', () => {
  it('has a closed key list whose queue names match the runtimes\' constants', () => {
    expect([...WAKE_QUEUE_NAMES].sort()).toEqual([
      ASHBY_SIGNAL_QUEUE, ASHBY_IMPORT_QUEUE, ASHBY_INGESTION_QUEUE, ASHBY_PROFILE_QUEUE,
      CANDIDATE_QUESTIONS_QUEUE, QUESTION_PARTS_QUEUE, PHONE_DIAL_QUEUE,
    ].sort());
    expect(isWakeKey('ashby:reconcile')).toBe(true);
    expect(isWakeKey('queue:ashby.signal')).toBe(true);
    expect(isWakeKey('queue:anything.else')).toBe(false);
    expect(isWakeKey('ashby:everything')).toBe(false);
    expect(queueWakeKey('recording.finalize')).toBeNull();
    for (const key of WAKE_KEYS) expect(key).toMatch(/^[a-z0-9:._-]{1,64}$/);
  });

  it('reads LOOP_WAKE_MODE: only an exact "on" turns it on', () => {
    expect(loopWakeMode({})).toBe('off');
    expect(loopWakeMode({ LOOP_WAKE_MODE: 'on' })).toBe('on');
    expect(loopWakeMode({ LOOP_WAKE_MODE: ' On ' })).toBe('on');
    expect(loopWakeMode({ LOOP_WAKE_MODE: '1' })).toBe('off');
  });

  it('off (default) delivers nothing; on delivers to every subscriber; unsubscribe stops it', () => {
    const got: string[] = [];
    const off1 = registerWake('ashby:progress', () => got.push('a'));
    registerWake('ashby:progress', () => got.push('b'));
    expect(wake('ashby:progress')).toBe(false);
    expect(got).toEqual([]);
    process.env.LOOP_WAKE_MODE = 'on';
    expect(wake('ashby:progress')).toBe(true);
    expect(got).toEqual(['a', 'b']);
    off1();
    off1(); // idempotent
    wake('ashby:progress');
    expect(got).toEqual(['a', 'b', 'b']);
    expect(wake('ashby:operation')).toBe(false); // nobody listens
  });

  it('never throws: a throwing subscriber is contained and the others still run', () => {
    process.env.LOOP_WAKE_MODE = 'on';
    const got: string[] = [];
    registerWake('ashby:operation', () => { throw new Error('subscriber broke'); });
    registerWake('ashby:operation', () => got.push('ok'));
    expect(() => wake('ashby:operation')).not.toThrow();
    expect(got).toEqual(['ok']);
    expect(wake('not-a-key' as never)).toBe(false);
  });

  it('rate-limits per source with ONE trailing wake at the end of the gap (reconcile from a rejected webhook 30 s, phone due 2 s)', () => {
    process.env.LOOP_WAKE_MODE = 'on';
    process.env.PHONE_WAKE_MODE = 'on';
    let t = 1_000_000;
    const timers: Array<{ fn: () => void; at: number }> = [];
    resetWakeBusForTests(() => t, {
      setTimer: (fn, ms) => { const h = { fn, at: t + ms }; timers.push(h); return h; },
      clearTimer: (h) => { const i = timers.indexOf(h as never); if (i >= 0) timers.splice(i, 1); },
    });
    const fire = () => {
      for (const h of [...timers].sort((a, b) => a.at - b.at)) {
        if (h.at <= t) { timers.splice(timers.indexOf(h), 1); h.fn(); }
      }
    };
    let reconciles = 0;
    let dues = 0;
    registerWake('ashby:reconcile', () => { reconciles += 1; });
    registerWake('phone:due', () => { dues += 1; });
    expect(WAKE_MIN_GAP_MS['ashby:reconcile']).toEqual({ unauthenticated: 30_000 });
    for (let i = 0; i < 100; i++) { // 10 s of storm
      expect(wake('ashby:reconcile', 'unauthenticated')).toBe(true);
      wake('phone:due', 'call_ended');
      t += 100;
      fire();
    }
    expect(reconciles).toBe(1);
    // Delivered at 0 s, then one trailing wake at the end of each 2 s gap
    // (2, 4, 6, 8, 10 s): never more often than the gap, never dropped.
    expect(dues).toBe(6);
    t += 30_000;
    fire();
    expect(reconciles).toBe(2); // the deferred one: delivered at the end of the gap, once
    expect(dues).toBe(6);
    // An authenticated source (an admin's mapping resume, a 5xx) is never held.
    wake('ashby:reconcile', 'unauthenticated');
    expect(wake('ashby:reconcile')).toBe(true);
    expect(reconciles).toBe(3);
  });
});

// ── Queue.enqueue ──────────────────────────────────────────────────────────

describe('Queue.enqueue wakes the loop that serves the queue', () => {
  function queueAt(iso: string): Queue {
    const clock = () => iso;
    return new Queue(new MemoryAdapter({ clock }), { clock });
  }

  it('wakes after the adapter returned, for a job claimable now; not for a later job; not when off', async () => {
    const woke: string[] = [];
    registerWake('queue:ashby.import', () => woke.push('import'));
    const q = queueAt('2026-12-11T10:00:00.000Z');

    await q.enqueue(ASHBY_IMPORT_QUEUE, {});
    expect(woke).toEqual([]); // LOOP_WAKE_MODE unset

    process.env.LOOP_WAKE_MODE = 'on';
    await q.enqueue(ASHBY_IMPORT_QUEUE, { n: 1 });
    expect(woke).toEqual(['import']);

    await q.enqueue(ASHBY_IMPORT_QUEUE, { n: 2 }, { scheduledAt: '2026-12-11T10:05:00.000Z' });
    expect(woke).toEqual(['import']); // scheduled for later: its loop's timer finds it

    await q.enqueue('some.other.queue', {});
    expect(wakeQueue('some.other.queue')).toBe(false);
  });

  it('does not wake when the adapter throws (nothing was written)', async () => {
    process.env.LOOP_WAKE_MODE = 'on';
    const woke: string[] = [];
    registerWake('queue:ashby.signal', () => woke.push('signal'));
    const broken = new Queue({
      enqueue: async () => { throw new Error('insert failed'); },
    } as never);
    await expect(broken.enqueue(ASHBY_SIGNAL_QUEUE, {})).rejects.toThrow();
    expect(woke).toEqual([]);
  });
});

// ── Ashby loop wiring ──────────────────────────────────────────────────────

describe('ashbyLoopWiring', () => {
  const names = ['signal', 'questions', 'operation', 'reconcile', 'reclaim', 'profile_sweep', ASHBY_PROGRESS_LOOP];
  const loops: SchedulerLoopConfig[] = names.map((name) => ({ name, intervalMs: 5_000, tick: async () => false }));
  const input = {
    signalQueues: [ASHBY_SIGNAL_QUEUE, ASHBY_IMPORT_QUEUE, ASHBY_INGESTION_QUEUE, ASHBY_PROFILE_QUEUE],
    questionQueues: [CANDIDATE_QUESTIONS_QUEUE, QUESTION_PARTS_QUEUE],
  };
  const byName = (list: SchedulerLoopConfig[]) => Object.fromEntries(list.map((l) => [l.name, l]));

  it('wakes off: reconcile, profile sweep and progress keep 60 s; nothing else is touched', () => {
    const w = byName(ashbyLoopWiring({ ...input, wakeModeOn: false }, loops));
    expect(w.reconcile!.idleCeilingMs).toBe(60_000);
    expect(w.profile_sweep!.idleCeilingMs).toBe(60_000);
    expect(w[ASHBY_PROGRESS_LOOP]!.idleCeilingMs).toBe(60_000);
    expect(w.reclaim!.idleCeilingMs).toBeUndefined();
    expect(w.reclaim!.wakeKeys).toBeUndefined();
    expect(w.signal!.wakeKeys).toEqual([
      'queue:ashby.signal', 'queue:ashby.import', 'queue:ashby.ingestion', 'queue:ashby.profile',
    ]);
    expect(w.questions!.wakeKeys).toEqual(['queue:candidate.questions', 'queue:question.parts']);
    expect(w.operation!.wakeKeys).toEqual(['ashby:operation']);
    expect(w.reconcile!.wakeKeys).toEqual(['ashby:reconcile']);
    // Tick functions and intervals are the originals.
    for (const l of loops) {
      expect(w[l.name]!.tick).toBe(l.tick);
      expect(w[l.name]!.intervalMs).toBe(l.intervalMs);
    }
  });

  it('wakes on: reconcile rests 2 minutes, progress its own interval; profile sweep stays 60 s', () => {
    const w = byName(ashbyLoopWiring({ ...input, wakeModeOn: true }, loops));
    expect(w.reconcile!.idleCeilingMs).toBe(120_000);
    expect(w[ASHBY_PROGRESS_LOOP]!.idleCeilingMs).toBeUndefined();
    expect(w[ASHBY_PROGRESS_LOOP]!.wakeKeys).toEqual(['ashby:progress']);
    expect(w.profile_sweep!.idleCeilingMs).toBe(60_000);
  });
});

// ── Drain knobs ────────────────────────────────────────────────────────────

describe('loadAshbyDrainConfig', () => {
  it('defaults to a total of 2, today\'s count (signal 2, import 2, ingestion 1, profile 1), and 3 requests a second', () => {
    expect(loadAshbyDrainConfig({})).toEqual({
      totalConcurrency: 2,
      perQueue: { signal: 2, import: 2, ingestion: 1, profile: 1 },
      maxRps: 3,
    });
  });

  it('clamps every knob and never lets a queue exceed the total', () => {
    const c = loadAshbyDrainConfig({
      ASHBY_RUNNER_CONCURRENCY: '99',
      ASHBY_QUEUE_CONCURRENCY_SIGNAL: '0',
      ASHBY_QUEUE_CONCURRENCY_IMPORT: '5',
      ASHBY_QUEUE_CONCURRENCY_INGESTION: 'abc',
      ASHBY_MAX_RPS: '50',
    });
    expect(c.totalConcurrency).toBe(ASHBY_DRAIN_BOUNDS.totalConcurrency.max);
    expect(c.perQueue.signal).toBe(1);
    expect(c.perQueue.import).toBe(5);
    expect(c.perQueue.ingestion).toBe(1);
    expect(c.maxRps).toBe(10);
    const small = loadAshbyDrainConfig({ ASHBY_RUNNER_CONCURRENCY: '1', ASHBY_QUEUE_CONCURRENCY_SIGNAL: '6' });
    expect(small.perQueue.signal).toBe(1);
    expect(loadAshbyDrainConfig({ ASHBY_MAX_RPS: '0' }).maxRps).toBe(0);
  });
});

// ── The Ashby request limiter ──────────────────────────────────────────────

describe('Ashby request limiter', () => {
  it('spaces requests to the rate after the burst, with a fake clock', async () => {
    let t = 0;
    const grantedAt: number[] = [];
    const limiter = createAshbyRateLimiter({ ratePerSec: 4, now: () => t, sleep: async (ms) => { await Promise.resolve(); t += ms; } });
    const all = Array.from({ length: 8 }, () => limiter.acquire().then(() => { grantedAt.push(t); }));
    await Promise.all(all);
    // The burst of 4 at once, then one every 250 ms.
    expect(grantedAt).toEqual([0, 0, 0, 0, 250, 500, 750, 1_000]);
  });

  it('holds 4 a second over a long run (fake clock)', async () => {
    let t = 0;
    const limiter = createAshbyRateLimiter({ ratePerSec: 4, now: () => t, sleep: async (ms) => { t += ms; } });
    for (let i = 0; i < 400; i++) await limiter.acquire();
    // 400 sends: 4 at once, then 396 at 4 a second = 99 s.
    expect(t).toBe(99_000);
  });

  it('is absent by default and with drain on but ASHBY_MAX_RPS=0; present with drain on', () => {
    expect(processAshbyRateLimiter({})).toBeNull();
    resetProcessAshbyRateLimiterForTests();
    expect(processAshbyRateLimiter({ QUEUE_DRAIN_MODE: 'on', ASHBY_MAX_RPS: '0' })).toBeNull();
    resetProcessAshbyRateLimiterForTests();
    const one = processAshbyRateLimiter({ QUEUE_DRAIN_MODE: 'on' });
    expect(one).not.toBeNull();
    // Process-wide: every later caller gets the same bucket.
    expect(processAshbyRateLimiter({ QUEUE_DRAIN_MODE: 'on' })).toBe(one);
  });

  function res(status: number, body: string, headers: Record<string, string> = {}): AshbyTransportResponse {
    return {
      status,
      ok: status >= 200 && status < 300,
      headers: { get: (n: string) => headers[n.toLowerCase()] ?? null },
      text: async () => body,
    };
  }
  const okBody = JSON.stringify({ success: true, results: [] });

  it('the client acquires once per attempt, before the send; 429 Retry-After is honoured exactly as before', async () => {
    const order: string[] = [];
    const limiter: AshbyRateLimiter = { acquire: async () => { order.push('acquire'); } };
    const steps = [res(429, '', { 'retry-after': '2' }), res(200, okBody)];
    let i = 0;
    const transport: AshbyTransport = async () => { order.push('send'); return steps[i++]!; };
    const sleeps: number[] = [];
    const client = new AshbyClient({
      apiKey: ['fixture', 'only'].join('-'),
      transport,
      rateLimiter: limiter,
      random: () => 0.5,
      sleep: async (ms) => { order.push('sleep'); sleeps.push(ms); },
    });
    await client.request('application.list', {});
    expect(order).toEqual(['acquire', 'send', 'sleep', 'acquire', 'send']);
    expect(sleeps).toEqual([2_000]);
  });

  it('a client with an injected transport and no limiter option never shares the process bucket', async () => {
    process.env.QUEUE_DRAIN_MODE = 'on';
    let sends = 0;
    const client = new AshbyClient({
      apiKey: ['fixture', 'only'].join('-'),
      transport: async () => { sends += 1; return res(200, okBody); },
    });
    for (let k = 0; k < 20; k++) await client.request('application.list', {});
    expect(sends).toBe(20);
  });
});
