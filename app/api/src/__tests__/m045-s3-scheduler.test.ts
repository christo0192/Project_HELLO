/**
 * M045 S3: the scheduler honours each interval and wakes on events (design 1B,
 * 1H). Every timer is injected and the clock is fake: nothing here sleeps.
 *
 * What is pinned:
 *  - legacy (the default) arms exactly the delays the pre-M045 formula gives,
 *    for the same jitter draws, with the same tick calls;
 *  - honor lets a 15-minute loop rest 15 minutes, leaves a loop under 60 s
 *    untouched, and never polls more often than legacy;
 *  - wake(): while a timer is pending, while a tick is in flight, while
 *    stopping; coalescing; idle-count reset; error back-off unchanged; a storm
 *    is bounded;
 *  - wake keys through the bus follow LOOP_WAKE_MODE and are dropped on stop;
 *  - every phone loop is pinned at 60 s;
 *  - an idle 15-minute loop is not reported stale at 14 minutes;
 *  - the beat helper;
 *  - two schedulers on one database (two machines) never process a job twice.
 */

import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  createLoopScheduler,
  effectiveIdleCeilingMs,
  isLoopStale,
  LEGACY_IDLE_CEILING_MS,
  nextBeatDelayMs,
  BEAT_PERIOD_MS,
  queueRunnerTick,
  schedulerIntervalMode,
  type SchedulerLoopConfig,
} from '../lib/scheduler.js';
import { resetWakeBusForTests, wake, wakeSubscriberCount } from '../lib/wake-bus.js';
import { phoneLoopWiring, PHONE_LOOP_IDLE_CEILING_MS } from '../lib/phone-runtime/runtime.js';
import {
  clearAshbySchedulerRegistration,
  registerAshbyScheduler,
  snapshotScheduler,
  STALE_TICK_MULTIPLIER,
  MIN_STALE_WINDOW_MS,
} from '../integrations/ashby/runtime-health.js';
import { Queue } from '../lib/queue/index.js';
import { MemoryAdapter } from '../lib/queue/memory-adapter.js';
import { createQueueRunner } from '../lib/queue/runner.js';

// ── Harness ────────────────────────────────────────────────────────────────

/** A fake clock with cancellable timers, fired in due order. */
function fakeClock(startMs = Date.UTC(2026, 11, 11, 0, 0, 0)) {
  let t = startMs;
  let seq = 0;
  const pending = new Map<number, { fn: () => void; at: number }>();
  const armed: Array<{ ms: number; at: number }> = [];
  return {
    setTimer: (fn: () => void, ms: number) => {
      const id = ++seq;
      pending.set(id, { fn, at: t + ms });
      armed.push({ ms, at: t });
      return { id, unref: () => {} };
    },
    clearTimer: (h: unknown) => { pending.delete((h as { id: number }).id); },
    now: () => t,
    armed,
    pendingCount: () => pending.size,
    /** Advance `ms`, firing every timer that falls due, in order, settling each tick. */
    async advance(ms: number): Promise<void> {
      const end = t + ms;
      for (;;) {
        let next: [number, { fn: () => void; at: number }] | null = null;
        for (const e of pending) if (e[1].at <= end && (!next || e[1].at < next[1].at)) next = e;
        if (!next) break;
        pending.delete(next[0]);
        t = next[1].at;
        next[1].fn();
        await settle();
      }
      t = end;
      await settle();
    },
  };
}

async function settle(): Promise<void> {
  for (let i = 0; i < 20; i++) await Promise.resolve();
}

/** Seeded jitter (LCG) that remembers the last value it gave. */
function seededRandom(seed = 12345) {
  let s = seed >>> 0;
  const r = { last: 0, next: () => 0 };
  r.next = () => {
    s = (Math.imul(s, 1664525) + 1013904223) >>> 0;
    r.last = s / 4294967296;
    return r.last;
  };
  return r;
}

/** The pre-M045 delay formula, written out independently of the code under test. */
function legacyDelay(base: number, idle: number, r: number): number {
  const exp = Math.min(base * Math.pow(2, Math.max(0, Math.min(idle, 10))), 60_000);
  return Math.max(1, Math.round(exp * (0.5 + r * 0.5)));
}

const ENV_KEYS = ['SCHEDULER_INTERVAL_MODE', 'LOOP_WAKE_MODE', 'QUEUE_DRAIN_MODE'] as const;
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
  clearAshbySchedulerRegistration();
});

// ── Mode parsing and the ceiling ───────────────────────────────────────────

describe('SCHEDULER_INTERVAL_MODE and the idle ceiling', () => {
  it('reads only an exact "honor" as honor; everything else is legacy', () => {
    expect(schedulerIntervalMode({})).toBe('legacy');
    expect(schedulerIntervalMode({ SCHEDULER_INTERVAL_MODE: 'honor' })).toBe('honor');
    expect(schedulerIntervalMode({ SCHEDULER_INTERVAL_MODE: ' HONOR ' })).toBe('honor');
    expect(schedulerIntervalMode({ SCHEDULER_INTERVAL_MODE: 'honour' })).toBe('legacy');
    expect(schedulerIntervalMode({ SCHEDULER_INTERVAL_MODE: 'on' })).toBe('legacy');
  });

  it('legacy is 60 s for every loop; honor is max(60 s, interval) or the explicit value, never below 60 s', () => {
    for (const intervalMs of [250, 5_000, 60_000, 120_000, 900_000]) {
      expect(effectiveIdleCeilingMs({ intervalMs }, 'legacy')).toBe(LEGACY_IDLE_CEILING_MS);
      expect(effectiveIdleCeilingMs({ intervalMs, idleCeilingMs: 999_999 }, 'legacy')).toBe(LEGACY_IDLE_CEILING_MS);
    }
    expect(effectiveIdleCeilingMs({ intervalMs: 5_000 }, 'honor')).toBe(60_000);
    expect(effectiveIdleCeilingMs({ intervalMs: 120_000 }, 'honor')).toBe(120_000);
    expect(effectiveIdleCeilingMs({ intervalMs: 900_000 }, 'honor')).toBe(900_000);
    expect(effectiveIdleCeilingMs({ intervalMs: 900_000, idleCeilingMs: 60_000 }, 'honor')).toBe(60_000);
    expect(effectiveIdleCeilingMs({ intervalMs: 900_000, idleCeilingMs: 120_000 }, 'honor')).toBe(120_000);
    // An explicit value below 60 s cannot make a loop poll faster than today.
    expect(effectiveIdleCeilingMs({ intervalMs: 900_000, idleCeilingMs: 1_000 }, 'honor')).toBe(60_000);
  });

  it('honor never leaves a loop resting longer than its health window allows (3 x interval, at least 30 s)', () => {
    // The production intervals of every loop the scheduler drives (design 3.1).
    const intervals = [5_000, 15_000, 30_000, 60_000, 90_000, 120_000, 300_000, 600_000, 900_000];
    for (const intervalMs of intervals) {
      const ceiling = effectiveIdleCeilingMs({ intervalMs }, 'honor');
      const window = Math.max(MIN_STALE_WINDOW_MS, intervalMs * STALE_TICK_MULTIPLIER);
      if (intervalMs >= 60_000) {
        // Longest rest + at least one whole interval of run time still fits.
        expect(ceiling + intervalMs).toBeLessThanOrEqual(window);
      } else {
        // Under 60 s: identical to legacy, so health sees exactly today.
        expect(ceiling).toBe(effectiveIdleCeilingMs({ intervalMs }, 'legacy'));
      }
    }
  });
});

// ── Default = today ────────────────────────────────────────────────────────

describe('with every switch at its default the scheduler arms exactly the pre-M045 delays', () => {
  it('same tick calls, same delays, same jitter draws (fake clock, seeded jitter)', async () => {
    const clock = fakeClock();
    const rnd = seededRandom(424242);
    const draws: number[] = [];
    const random = () => { const v = rnd.next(); draws.push(v); return v; };

    // Each loop answers a fixed pattern: work, idle, error, so every branch of
    // the back-off is exercised.
    const pattern = (name: string) => {
      let n = 0;
      return async () => {
        n += 1;
        calls.push(name);
        const k = n % 5;
        if (k === 3) throw new Error('boom');
        return k === 1;
      };
    };
    const calls: string[] = [];
    let dynamicBase = 10_000;
    const loops: SchedulerLoopConfig[] = [
      { name: 'fast', intervalMs: 5_000, tick: pattern('fast') },
      { name: 'minute', intervalMs: 60_000, tick: pattern('minute') },
      { name: 'quarter', intervalMs: 900_000, tick: pattern('quarter') },
      { name: 'dynamic', intervalMs: 120_000, intervalMsFor: () => dynamicBase, tick: pattern('dynamic') },
    ];
    // No intervalMode: read from the env, which is unset (the default).
    const scheduler = createLoopScheduler({
      loops, setTimer: clock.setTimer, clearTimer: clock.clearTimer, now: clock.now, random,
    });
    scheduler.start();

    // Start: one staggered timer per loop, round(interval * r), at least 1 ms.
    expect(clock.armed.map((a) => a.ms)).toEqual(
      loops.map((l, i) => Math.max(1, Math.round(l.intervalMs * draws[i]!))),
    );

    // Replay the run against the independent legacy model.
    const idle = new Map(loops.map((l) => [l.name, 0]));
    const results = new Map<string, number>(loops.map((l) => [l.name, 0]));
    const armedBefore = clock.armed.length;
    await clock.advance(6 * 3_600_000);
    dynamicBase = 10_000;

    // Every armed delay after the first stagger corresponds to one completed
    // tick of one loop, in order. Rebuild the expected delay for each.
    const after = clock.armed.slice(armedBefore);
    expect(after.length).toBe(calls.length);
    expect(after.length).toBeGreaterThan(100);
    calls.forEach((name, i) => {
      const loop = loops.find((l) => l.name === name)!;
      const n = (results.get(name) ?? 0) + 1;
      results.set(name, n);
      const k = n % 5;
      const didWork = k === 1;
      const errored = k === 3;
      const prevIdle = idle.get(name)!;
      const idleCount = didWork && !errored ? 0 : Math.min(prevIdle + 1, 10);
      idle.set(name, idleCount);
      const base = name === 'dynamic' ? 10_000 : loop.intervalMs;
      const r = draws[loops.length + i]!;
      expect(after[i]!.ms, `delay #${i} (${name})`).toBe(legacyDelay(base, idleCount, r));
    });
    // No loop ever rested longer than the legacy ceiling.
    expect(Math.max(...after.map((a) => a.ms))).toBeLessThanOrEqual(60_000);
    await scheduler.stop();
  });

  it('an explicit idleCeilingMs or wakeKeys changes nothing under the default modes', async () => {
    const run = async (decorate: boolean) => {
      const clock = fakeClock();
      const rnd = seededRandom(7);
      const loops: SchedulerLoopConfig[] = [
        { name: 'q', intervalMs: 900_000, tick: async () => false },
      ].map((l) => decorate ? { ...l, idleCeilingMs: 900_000, wakeKeys: ['ashby:reconcile'] as const } : l);
      const s = createLoopScheduler({ loops, setTimer: clock.setTimer, clearTimer: clock.clearTimer, now: clock.now, random: rnd.next });
      s.start();
      wake('ashby:reconcile'); // LOOP_WAKE_MODE unset: delivers nothing
      await clock.advance(3 * 3_600_000);
      await s.stop();
      return clock.armed.map((a) => a.ms);
    };
    expect(await run(true)).toEqual(await run(false));
  });
});

// ── honor ──────────────────────────────────────────────────────────────────

describe('SCHEDULER_INTERVAL_MODE=honor', () => {
  it('lets an idle 15-minute loop rest up to 15 minutes instead of 60 s', async () => {
    const clock = fakeClock();
    const ticks: number[] = [];
    const s = createLoopScheduler({
      intervalMode: 'honor',
      loops: [{ name: 'quarter', intervalMs: 900_000, tick: async () => { ticks.push(clock.now()); return false; } }],
      setTimer: clock.setTimer, clearTimer: clock.clearTimer, now: clock.now, random: () => 0.999,
    });
    s.start();
    await clock.advance(4 * 3_600_000);
    const gaps = ticks.slice(1).map((t, i) => t - ticks[i]!);
    expect(gaps.length).toBeGreaterThan(10);
    for (const gap of gaps) {
      expect(gap).toBeGreaterThan(60_000);
      expect(gap).toBeLessThanOrEqual(900_000);
    }
    await s.stop();
  });

  it('is read from the env when the option is not given', async () => {
    process.env.SCHEDULER_INTERVAL_MODE = 'honor';
    const clock = fakeClock();
    const s = createLoopScheduler({
      loops: [{ name: 'quarter', intervalMs: 900_000, tick: async () => false }],
      setTimer: clock.setTimer, clearTimer: clock.clearTimer, now: clock.now, random: () => 0.999,
    });
    s.start();
    await clock.advance(3_600_000);
    expect(Math.max(...clock.armed.slice(1).map((a) => a.ms))).toBeGreaterThan(60_000);
    await s.stop();
  });

  it('leaves a loop under 60 s exactly as legacy (same delays)', async () => {
    const run = async (mode: 'legacy' | 'honor') => {
      const clock = fakeClock();
      const rnd = seededRandom(99);
      let n = 0;
      const s = createLoopScheduler({
        intervalMode: mode,
        loops: [{ name: 'fast', intervalMs: 5_000, tick: async () => { n += 1; return n % 4 === 0; } }],
        setTimer: clock.setTimer, clearTimer: clock.clearTimer, now: clock.now, random: rnd.next,
      });
      s.start();
      await clock.advance(2 * 3_600_000);
      await s.stop();
      return clock.armed.map((a) => a.ms);
    };
    expect(await run('honor')).toEqual(await run('legacy'));
  });

  it('pins every phone loop at 60 s: honor arms the same delays as legacy for a 120 s phone loop', async () => {
    const raw: SchedulerLoopConfig[] = [
      { name: 'phone-due', intervalMs: 15_000, tick: async () => true },
      { name: 'phone-maintain', intervalMs: 120_000, tick: async () => false },
      { name: 'phone-dial', intervalMs: 15_000, tick: async () => false },
    ];
    // PHONE_WAKE_MODE unset (default): no phone loop gets a wake key at all.
    for (const loop of phoneLoopWiring(raw)) expect(loop.wakeKeys).toBeUndefined();
    const wired = phoneLoopWiring(raw, true);
    for (const loop of wired) expect(loop.idleCeilingMs).toBe(PHONE_LOOP_IDLE_CEILING_MS);
    expect(PHONE_LOOP_IDLE_CEILING_MS).toBe(60_000);
    expect(wired.find((l) => l.name === 'phone-due')!.wakeKeys).toEqual(['phone:due']);
    expect(wired.find((l) => l.name === 'phone-dial')!.wakeKeys).toEqual(['queue:phone.dial']);
    expect(wired.find((l) => l.name === 'phone-maintain')!.wakeKeys).toBeUndefined();

    const run = async (mode: 'legacy' | 'honor') => {
      const clock = fakeClock();
      const rnd = seededRandom(5);
      const s = createLoopScheduler({
        intervalMode: mode,
        loops: phoneLoopWiring([{ name: 'phone-maintain', intervalMs: 120_000, tick: async () => false }]),
        setTimer: clock.setTimer, clearTimer: clock.clearTimer, now: clock.now, random: rnd.next,
      });
      s.start();
      await clock.advance(2 * 3_600_000);
      await s.stop();
      return clock.armed.map((a) => a.ms);
    };
    const honor = await run('honor');
    expect(honor).toEqual(await run('legacy'));
    expect(Math.max(...honor.slice(1))).toBeLessThanOrEqual(60_000);
  });

  it('keeps the error back-off: a failing 15-minute loop backs off to its ceiling, no faster', async () => {
    const clock = fakeClock();
    const ticks: number[] = [];
    const s = createLoopScheduler({
      intervalMode: 'honor',
      loops: [{ name: 'broken', intervalMs: 900_000, tick: async () => { ticks.push(clock.now()); throw new Error('x'); } }],
      setTimer: clock.setTimer, clearTimer: clock.clearTimer, now: clock.now, random: () => 0.5,
    });
    s.start();
    await clock.advance(3 * 3_600_000);
    const gaps = ticks.slice(1).map((t, i) => t - ticks[i]!);
    // min(900 s x 2^k, ceiling 900 s) x (0.5 + 0.5 x 0.5): the ceiling, jittered, never less.
    for (const gap of gaps) expect(gap).toBe(675_000);
    expect(s.health().loops[0]!.consecutiveErrors).toBe(ticks.length);
    await s.stop();
  });
});

// ── Health ─────────────────────────────────────────────────────────────────

describe('health under honor', () => {
  it('an idle 15-minute loop is not stale at 14 minutes, and is stale only past its window', async () => {
    const clock = fakeClock();
    const s = createLoopScheduler({
      intervalMode: 'honor',
      loops: [{ name: 'reconcile', intervalMs: 900_000, tick: async () => false }],
      setTimer: clock.setTimer, clearTimer: clock.clearTimer, now: clock.now, random: () => 0.999,
    });
    registerAshbyScheduler(s, { reconcile: 900_000 });
    s.start();
    // Run until the loop has ticked a few times and is resting its full interval.
    await clock.advance(2 * 3_600_000);
    const last = Date.parse(s.health().loops[0]!.lastTickAt!);
    const at14 = last + 14 * 60_000;
    const view = snapshotScheduler(at14).loops.find((l) => l.name === 'reconcile')!;
    expect(view.stale).toBe(false);
    // The shared predicate agrees, with the window every health surface uses.
    const window = Math.max(MIN_STALE_WINDOW_MS, 900_000 * STALE_TICK_MULTIPLIER);
    expect(isLoopStale(s.health().loops[0]!, { running: true, nowMs: at14, windowMs: window })).toBe(false);
    // A loop that truly stopped ticking is still caught.
    expect(snapshotScheduler(last + window + 1).loops[0]!.stale).toBe(true);
    await s.stop();
  });
});

// ── wake() ─────────────────────────────────────────────────────────────────

describe('wake()', () => {
  function oneLoop(opts: { tick?: () => Promise<boolean>; intervalMs?: number; coalesce?: number } = {}) {
    const clock = fakeClock();
    const ticks: number[] = [];
    const s = createLoopScheduler({
      intervalMode: 'honor',
      wakeCoalesceMs: opts.coalesce,
      loops: [{
        name: 'L',
        intervalMs: opts.intervalMs ?? 900_000,
        tick: opts.tick ?? (async () => { ticks.push(clock.now()); return false; }),
      }],
      setTimer: clock.setTimer, clearTimer: clock.clearTimer, now: clock.now, random: () => 0.999,
    });
    return { clock, ticks, s };
  }

  it('while a timer is pending: replaces it with a tick after the 200 ms coalescing delay', async () => {
    const { clock, ticks, s } = oneLoop();
    s.start();
    await clock.advance(1_000);
    expect(ticks).toHaveLength(0);
    const before = clock.now();
    expect(s.wake('L')).toBe(true);
    expect(clock.pendingCount()).toBe(1); // replaced, not added
    await clock.advance(199);
    expect(ticks).toHaveLength(0);
    await clock.advance(1);
    expect(ticks).toEqual([before + 200]);
    await s.stop();
  });

  it('coalesces a burst: many wakes inside the window cause one tick', async () => {
    const { clock, ticks, s } = oneLoop();
    s.start();
    for (let i = 0; i < 50; i++) { s.wake('L'); await clock.advance(3); }
    await clock.advance(500);
    expect(ticks).toHaveLength(1);
    await s.stop();
  });

  it('keeps a timer that is already due sooner than the coalescing delay', async () => {
    const { clock, ticks, s } = oneLoop({ intervalMs: 1_000 });
    s.start(); // stagger: round(1000 x 0.999) = 999 ms
    await clock.advance(900);
    expect(s.wake('L')).toBe(true);
    await clock.advance(99);
    expect(ticks).toHaveLength(1); // fired at 999, not pushed to 1100
    await s.stop();
  });

  it('while a tick is in flight: asks for exactly one re-run after it settles', async () => {
    let release!: () => void;
    let calls = 0;
    const { clock, s } = oneLoop({
      tick: async () => {
        calls += 1;
        if (calls === 1) await new Promise<void>((r) => { release = r; });
        return false;
      },
    });
    s.start();
    await clock.advance(900_000); // first tick starts and blocks
    expect(calls).toBe(1);
    for (let i = 0; i < 10; i++) expect(s.wake('L')).toBe(true);
    release();
    await settle();
    await clock.advance(200);
    expect(calls).toBe(2); // one re-run, not ten, never overlapping
    await clock.advance(1_000);
    expect(calls).toBe(2);
    await s.stop();
  });

  it('resets the idle count: the tick after a wake comes back on the base cadence', async () => {
    const clock = fakeClock();
    let n = 0;
    const s = createLoopScheduler({
      intervalMode: 'legacy',
      loops: [{ name: 'L', intervalMs: 5_000, tick: async () => { n += 1; return false; } }],
      setTimer: clock.setTimer, clearTimer: clock.clearTimer, now: clock.now, random: () => 0.999,
    });
    s.start();
    await clock.advance(10 * 60_000); // idle: backed off to the 60 s ceiling
    expect(clock.armed.at(-1)!.ms).toBe(Math.round(60_000 * (0.5 + 0.999 * 0.5)));
    s.wake('L');
    await clock.advance(200);
    // The woken tick was idle too: idle went 0 -> 1, so the next delay is base x 2, not the ceiling.
    expect(clock.armed.at(-1)!.ms).toBe(Math.round(10_000 * (0.5 + 0.999 * 0.5)));
    await s.stop();
  });

  it('never shortens an error back-off, and a storm of 100 wakes against a throwing tick stays bounded', async () => {
    let calls = 0;
    const { clock, s } = oneLoop({ intervalMs: 5_000, tick: async () => { calls += 1; throw new Error('db down'); } });
    s.start();
    const answers: boolean[] = [];
    // 100 wakes over 10 s.
    for (let i = 0; i < 100; i++) {
      answers.push(s.wake('L'));
      await clock.advance(100);
    }
    // The first wake (and one inside its coalescing window) ran ONE tick; it
    // threw, and every wake after that was refused.
    expect(answers.slice(0, 2)).toEqual([true, true]);
    expect(answers.slice(2).every((a) => a === false)).toBe(true);
    // Ticks: the woken one plus what the error back-off allows in 10 s (5 s x 2^k x [0.5,1)).
    expect(calls).toBeLessThanOrEqual(3);
    await s.stop();
  });

  it('a storm against a healthy tick is bounded by the coalescing window (at most 5 ticks a second)', async () => {
    const { clock, ticks, s } = oneLoop();
    s.start();
    for (let i = 0; i < 100; i++) { s.wake('L'); await clock.advance(10); } // 100 wakes in 1 s
    await clock.advance(200);
    expect(ticks.length).toBeGreaterThan(0);
    expect(ticks.length).toBeLessThanOrEqual(6);
    await s.stop();
  });

  it('is a no-op (false) before start, after stop, while stopping, and for an unknown loop; never throws', async () => {
    let release!: () => void;
    let blocked = false;
    const clock = fakeClock();
    const s = createLoopScheduler({
      intervalMode: 'honor',
      loops: [{ name: 'L', intervalMs: 1_000, tick: async () => { blocked = true; await new Promise<void>((r) => { release = r; }); return false; } }],
      setTimer: clock.setTimer, clearTimer: clock.clearTimer, now: clock.now, random: () => 0.5,
    });
    expect(s.wake('L')).toBe(false);
    s.start();
    expect(s.wake('nope')).toBe(false);
    await clock.advance(1_000);
    expect(blocked).toBe(true);
    const stopping = s.stop();
    expect(s.wake('L')).toBe(false);
    release();
    await stopping;
    expect(s.wake('L')).toBe(false);
    expect(clock.pendingCount()).toBe(0);
  });
});

// ── Wake keys through the bus ──────────────────────────────────────────────

describe('wake keys and LOOP_WAKE_MODE', () => {
  it('off (default): a bus wake reaches nothing; on: it wakes the loop; after stop the key is dropped', async () => {
    const clock = fakeClock();
    const ticks: number[] = [];
    const s = createLoopScheduler({
      intervalMode: 'honor',
      loops: [{ name: 'reconcile', intervalMs: 900_000, wakeKeys: ['ashby:reconcile'], tick: async () => { ticks.push(clock.now()); return false; } }],
      setTimer: clock.setTimer, clearTimer: clock.clearTimer, now: clock.now, random: () => 0.999,
    });
    expect(wakeSubscriberCount('ashby:reconcile')).toBe(0);
    s.start();
    expect(wakeSubscriberCount('ashby:reconcile')).toBe(1);

    expect(wake('ashby:reconcile')).toBe(false);
    await clock.advance(10_000);
    expect(ticks).toHaveLength(0);

    process.env.LOOP_WAKE_MODE = 'on';
    expect(wake('ashby:reconcile')).toBe(true);
    await clock.advance(200);
    expect(ticks).toHaveLength(1);

    await s.stop();
    expect(wakeSubscriberCount('ashby:reconcile')).toBe(0);
    expect(wake('ashby:reconcile')).toBe(false);
  });
});

// ── The shared beat ────────────────────────────────────────────────────────

describe('nextBeatDelayMs (the shared beat, 1H)', () => {
  const at = (h: number, m: number, s = 0, ms = 0) => Date.UTC(2026, 11, 11, h, m, s, ms);

  it('lands on the next quarter hour plus the offset, never 0', () => {
    expect(nextBeatDelayMs(at(10, 7))).toBe(8 * 60_000);
    expect(nextBeatDelayMs(at(10, 14, 59, 999))).toBe(1);
    expect(nextBeatDelayMs(at(10, 15))).toBe(BEAT_PERIOD_MS); // on a beat: the NEXT one
    expect(nextBeatDelayMs(at(10, 15), 5_000)).toBe(5_000);
    expect(nextBeatDelayMs(at(10, 15, 5), 5_000)).toBe(BEAT_PERIOD_MS);
  });

  it('clamps the offset to [0, 20 s] and puts every beat loop inside one 2-minute window', () => {
    expect(nextBeatDelayMs(at(10, 0), 999_999)).toBe(20_000);
    expect(nextBeatDelayMs(at(10, 0), -5)).toBe(BEAT_PERIOD_MS);
    const now = at(9, 3, 17, 250);
    const fires = [0, 7_000, 13_000, 19_999].map((o) => now + nextBeatDelayMs(now, o));
    expect(Math.max(...fires) - Math.min(...fires)).toBeLessThan(120_000);
    for (const f of fires) expect(new Date(f).getUTCMinutes() % 15).toBe(0);
  });

  it('a beat loop ticks on the quarter hours; a wake still runs it at once', async () => {
    const clock = fakeClock(Date.UTC(2026, 11, 11, 10, 7));
    const ticks: number[] = [];
    const s = createLoopScheduler({
      intervalMode: 'honor',
      loops: [{ name: 'B', intervalMs: 900_000, beatOffsetMs: 3_000, tick: async () => { ticks.push(clock.now()); return false; } }],
      setTimer: clock.setTimer, clearTimer: clock.clearTimer, now: clock.now, random: () => 0.5,
    });
    s.start();
    await clock.advance(46 * 60_000);
    expect(ticks.map((t) => new Date(t).toISOString().slice(11, 19))).toEqual(['10:15:03', '10:30:03', '10:45:03']);
    s.wake('B');
    await clock.advance(200);
    expect(ticks).toHaveLength(4);
    await s.stop();
  });
});

// ── Two machines, one database ─────────────────────────────────────────────

describe('two schedulers on one database (two machines)', () => {
  it('never process a job twice, with wakes on and both runners draining', async () => {
    process.env.LOOP_WAKE_MODE = 'on';
    const clock = fakeClock();
    let iso = new Date(clock.now()).toISOString();
    const qclock = () => iso;
    const queue = new Queue(new MemoryAdapter({ clock: qclock }), { clock: qclock });
    const seen = new Map<number, number>();
    const handler = async (job: { payload: unknown }) => {
      const i = (job.payload as { i: number }).i;
      seen.set(i, (seen.get(i) ?? 0) + 1);
    };
    const machines = [1, 2].map((m) => {
      const runner = createQueueRunner({
        queue, handlers: { 'ashby.signal': handler }, owner: `machine-${m}`, leaseSeconds: 30,
        pollMs: 5_000, concurrency: 2,
        drain: { sleep: async () => {}, passCeiling: { reserve: (t: number) => t } },
      });
      const s = createLoopScheduler({
        intervalMode: 'honor',
        loops: [{ name: 'signal', intervalMs: 5_000, wakeKeys: ['queue:ashby.signal'], tick: queueRunnerTick(runner) }],
        setTimer: clock.setTimer, clearTimer: clock.clearTimer, now: clock.now, random: () => 0.5,
      });
      s.start();
      return { runner, s };
    });
    for (let i = 0; i < 200; i++) {
      await queue.enqueue('ashby.signal', { i }); // wakes BOTH machines' loops
      if (i % 20 === 0) { await clock.advance(250); iso = new Date(clock.now()).toISOString(); }
    }
    for (let k = 0; k < 40; k++) { await clock.advance(1_000); iso = new Date(clock.now()).toISOString(); }
    expect(seen.size).toBe(200);
    expect([...seen.values()].every((n) => n === 1)).toBe(true);
    for (const m of machines) { await m.s.stop(); await m.runner.stop(); }
  });
});
