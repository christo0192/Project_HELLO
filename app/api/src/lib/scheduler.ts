/**
 * lib/scheduler.ts — the process's only owner of recurring background work.
 *
 * This module was `integrations/ashby/scheduler.ts`. It moved here because a
 * SECOND subsystem — authoritative-recording finalization — now needs the same
 * primitive, and that subsystem must keep converging while the Ashby runtime is
 * paused. A recording sweeper reached through an Ashby import path would be
 * Ashby-coupled by construction, which is exactly the dependency the canary
 * makes unacceptable.
 *
 * The move is mechanical with ONE behavioural correction. The claim that the
 * module "constructs nothing Ashby-specific" was FALSE: it emitted
 * `ashby_scheduler_tick`, `ashby_scheduler_tick_error`, and — the real problem
 * — the process-global gauge `ashby_scheduler_running`. Two schedulers in one
 * process would each write that gauge, so stopping one would report the other
 * as stopped. The metric name prefix is therefore per-instance, defaulting to
 * `ashby` so the existing suite and dashboards are untouched.
 *
 * DESIGN CHOICES (unchanged)
 *  - Self-rescheduling `setTimeout`, never `setInterval`: a slow tick can never
 *    stack on itself, and the next delay is computed from the outcome.
 *  - Every timer is jittered so N machines de-synchronise instead of forming a
 *    thundering herd. Correctness across machines comes from the DB leases, not
 *    from assuming how many processes exist — `auto_start_machines` means that
 *    number is not ours to assume.
 *  - Every timer is `.unref()`d so a scheduler alone never holds the process up.
 *  - A throwing tick is caught, counted, and backed off — it never kills a loop.
 *  - `stop()` is idempotent, clears pending timers, and awaits in-flight ticks.
 *
 * Nothing here is constructed when the owning runtime's gates are closed.
 *
 * ── M045 S3: HONOUR EACH INTERVAL, WAKE ON EVENTS (design 1B, 1H) ──────
 *  - `SCHEDULER_INTERVAL_MODE` = `legacy` (default) | `honor`. Every delay is
 *    `nextPollDelayMs(base, idle, random, ceiling)`. Under `legacy` the
 *    ceiling is 60 s for every loop, exactly as before (so a loop configured
 *    for 15 minutes really ran every 30 to 60 s). Under `honor` it is the
 *    loop's `idleCeilingMs` when given, else `max(60 s, intervalMs)`: a
 *    15-minute loop rests up to 15 minutes, and a loop under 60 s is
 *    unchanged. `honor` never makes a loop poll MORE often than `legacy`.
 *  - `wake(loopName)`: run that loop soon (after `wakeCoalesceMs`, default
 *    200 ms) instead of at its timer. Single-flight is kept: a wake during a
 *    tick asks for ONE re-run after it. A wake resets the idle count. It never
 *    shortens an error back-off, never throws, and is a no-op while stopping.
 *    A loop that declares `wakeKeys` is subscribed to those keys on the
 *    process wake bus (`lib/wake-bus.ts`) while it is started; the bus is the
 *    switch (`LOOP_WAKE_MODE`, default off = nothing is ever woken).
 *  - `beatOffsetMs`: the shared beat (1H). A loop that sets it is timed to the
 *    wall-clock quarter hours (plus the offset) instead of its interval.
 *    Provided with tests; no loop opts in in S3.
 */

import { createQueueRunner, nextPollDelayMs, type QueueRunnerHandle, type QueueHandler } from './queue/runner.js';
import { counter, gauge } from './metrics.js';
import { registerWake, type WakeKey } from './wake-bus.js';

// The env-contract checker scans for `process.env.<VAR>` literals.
const _contractVisibleEnvReads = [process.env.SCHEDULER_INTERVAL_MODE];
void _contractVisibleEnvReads;

/** The ceiling every loop had before M045, and still has under `legacy`. */
export const LEGACY_IDLE_CEILING_MS = 60_000;

/** Default delay between a wake and the tick it causes (coalesces a burst). */
export const DEFAULT_WAKE_COALESCE_MS = 200;

export type SchedulerIntervalMode = 'legacy' | 'honor';

/** `SCHEDULER_INTERVAL_MODE`: exactly `honor` (case and space ignored) honours intervals; anything else is `legacy`. */
export function schedulerIntervalMode(source: NodeJS.ProcessEnv = process.env): SchedulerIntervalMode {
  return (source.SCHEDULER_INTERVAL_MODE ?? '').trim().toLowerCase() === 'honor' ? 'honor' : 'legacy';
}

/**
 * The idle ceiling a loop's delays are capped at, in a mode.
 *
 * `legacy`: 60 s for every loop (today). `honor`: the explicit
 * `idleCeilingMs`, else `max(60 s, intervalMs)`; never below 60 s, so no loop
 * polls more often than it did under `legacy`. The static `intervalMs` (not a
 * per-tick `intervalMsFor` value) decides it, so the ceiling, and with it the
 * longest rest, is known at construction and the health windows (3 x the
 * static interval) always cover it.
 */
export function effectiveIdleCeilingMs(
  loop: Pick<SchedulerLoopConfig, 'intervalMs' | 'idleCeilingMs'>,
  mode: SchedulerIntervalMode,
): number {
  if (mode !== 'honor') return LEGACY_IDLE_CEILING_MS;
  const explicit = loop.idleCeilingMs;
  const wanted = typeof explicit === 'number' && Number.isFinite(explicit) && explicit > 0
    ? explicit
    : loop.intervalMs;
  const finite = typeof wanted === 'number' && Number.isFinite(wanted) ? wanted : LEGACY_IDLE_CEILING_MS;
  return Math.max(LEGACY_IDLE_CEILING_MS, Math.round(finite));
}

/** Period of the shared beat (1H): the wall-clock quarter hours. */
export const BEAT_PERIOD_MS = 15 * 60_000;
/** A beat offset is a small fixed per-loop shift so beat loops share one 2-minute window. */
export const MAX_BEAT_OFFSET_MS = 20_000;

/**
 * Milliseconds from `nowMs` until the next beat: the next wall-clock multiple
 * of `periodMs` (minutes 0, 15, 30, 45 by default) plus `offsetMs` (clamped to
 * [0, 20 s]). Always in (0, periodMs]: exactly on a beat, the answer is the
 * NEXT beat, never 0, so a beat loop cannot spin.
 */
export function nextBeatDelayMs(nowMs: number, offsetMs = 0, periodMs = BEAT_PERIOD_MS): number {
  const period = Number.isFinite(periodMs) && periodMs >= 1_000 ? Math.floor(periodMs) : BEAT_PERIOD_MS;
  const offset = Number.isFinite(offsetMs) ? Math.min(Math.max(0, Math.floor(offsetMs)), MAX_BEAT_OFFSET_MS) : 0;
  const t = Number.isFinite(nowMs) ? Math.floor(nowMs) : 0;
  const since = (((t - offset) % period) + period) % period;
  return since === 0 ? period : period - since;
}

export interface SchedulerLoopConfig {
  /** Base delay between ticks (ms). Already clamped by the runtime config. */
  intervalMs: number;
  /**
   * Optional per-tick override of the base delay. A loop whose work has two
   * cadences — reconciliation ticks every 15 minutes at rest, but every few
   * seconds while a multi-run page-anchored sweep is in flight — returns the
   * one that applies right now. Values are clamped by the caller's own config
   * bounds; a non-finite or non-positive return falls back to `intervalMs`.
   */
  intervalMsFor?: () => number;
  /** Run one tick. Resolves true when it did useful work (shortens backoff). */
  tick: () => Promise<boolean>;
  /** Stable loop name for metrics/health. Never a secret. */
  name: string;
  /**
   * M045 S3. The longest rest under `SCHEDULER_INTERVAL_MODE=honor` (ignored
   * under `legacy`, where it is 60 s). Default `max(60 s, intervalMs)`. A loop
   * whose cadence is a correctness bound, or that still serves events no wake
   * reaches, passes 60_000 to keep exactly today's cadence.
   */
  idleCeilingMs?: number;
  /** M045 S3. Wake-bus keys that wake this loop (subscribed while started). */
  wakeKeys?: readonly WakeKey[];
  /** M045 S3 (1H). Time this loop to the shared beat instead of its interval. */
  beatOffsetMs?: number;
}

export interface LoopSchedulerOptions {
  loops: SchedulerLoopConfig[];
  /** M045 S3. Default: `schedulerIntervalMode()` read at construction. */
  intervalMode?: SchedulerIntervalMode;
  /** M045 S3. Delay between a wake and its tick. Default 200 ms. */
  wakeCoalesceMs?: number;
  /**
   * Metric-name prefix for this INSTANCE, e.g. `ashby` → `ashby_scheduler_tick`
   * and the `ashby_scheduler_running` gauge. Per-instance because the gauge is
   * process-global: two schedulers sharing a prefix would overwrite each
   * other's liveness. Defaults to `ashby` so the pre-existing Ashby metric
   * names and their suite are unchanged.
   */
  metricPrefix?: string;
  /** Injectable timer seam so tests use fake timers, never real sleeps. */
  setTimer?: (fn: () => void, ms: number) => { unref?: () => void };
  clearTimer?: (handle: unknown) => void;
  /** Injectable jitter in [0,1). */
  random?: () => number;
  /** Injectable clock (ms). */
  now?: () => number;
  onEvent?: (event: { loop: string; kind: 'tick' | 'error' | 'started' | 'stopped'; code?: string }) => void;
}

export interface SchedulerLoopHealth {
  name: string;
  running: boolean;
  /** ISO time of the last completed tick, or null if none yet. */
  lastTickAt: string | null;
  /**
   * ISO time at which `start()` last ARMED this loop, or null before the first
   * start. This is deliberately not "when the loop first ticked": `start()`
   * staggers the first tick by up to one whole interval, so between arming and
   * that first tick a perfectly healthy loop has no `lastTickAt` at all.
   * Liveness is therefore measured from the MOST RECENT of `lastTickAt` and
   * `startedAt` — see {@link loopStaleAnchorMs}. Re-stamped on every start, and
   * because the anchor is a maximum rather than a nullish fallback, a restart
   * genuinely opens a fresh grace window instead of inheriting the pre-stop
   * tick.
   */
  startedAt: string | null;
  ticks: number;
  errors: number;
  consecutiveErrors: number;
}

/**
 * The liveness anchor for a loop: the MOST RECENT of its last completed tick
 * and the moment it was last armed — never a simple `lastTickAt ?? startedAt`.
 *
 * The difference only shows up across a restart, and it matters there. `stop()`
 * clears the timers and marks the loop not-running, but it does NOT clear
 * `lastTickAt`; `start()` then re-stamps `startedAt`. A loop that ticked before
 * the stop therefore restarts holding an OLD `lastTickAt`, and a nullish
 * fallback would keep anchoring on it — reporting the freshly re-armed loop
 * stale for exactly the window this grace exists to give it. Taking the maximum
 * is what makes the re-arm actually re-arm.
 *
 * A timestamp that will not parse is discarded rather than poisoning the
 * comparison, and when neither anchor is usable the result is `NaN`, which
 * callers treat as stale — a running loop with no anchor at all must not read
 * as healthy.
 */
export function loopStaleAnchorMs(
  loop: Pick<SchedulerLoopHealth, 'lastTickAt' | 'startedAt'>,
): number {
  const candidates = [loop.lastTickAt, loop.startedAt]
    .map((iso) => (iso ? Date.parse(iso) : Number.NaN))
    .filter((ms) => Number.isFinite(ms));
  return candidates.length > 0 ? Math.max(...candidates) : Number.NaN;
}

/**
 * Whether a loop has gone quiet for longer than its own window.
 *
 * Exported and shared ON PURPOSE: this predicate previously existed in two
 * copies — one per health surface — and only one of them was corrected, so a
 * single scheduler reported two different staleness rules. One definition is
 * what stops that recurring.
 *
 * A stopped loop is never stale; it is stopped.
 */
export function isLoopStale(
  loop: Pick<SchedulerLoopHealth, 'lastTickAt' | 'startedAt'>,
  opts: { running: boolean; nowMs: number; windowMs: number },
): boolean {
  if (!opts.running) return false;
  const anchorMs = loopStaleAnchorMs(loop);
  return !Number.isFinite(anchorMs) || opts.nowMs - anchorMs > opts.windowMs;
}

export interface LoopSchedulerHandle {
  start(): void;
  stop(): Promise<void>;
  running(): boolean;
  /**
   * M045 S3. Run `loopName` soon instead of at its timer. True when the wake
   * was taken (a tick is now due within the coalescing delay, or a re-run was
   * requested). False when stopped, stopping, the loop is unknown, or the loop
   * is in error back-off. Never throws.
   */
  wake(loopName: string): boolean;
  /** Truthful health derived from real tick bookkeeping, not from "imported". */
  health(): { running: boolean; loops: SchedulerLoopHealth[] };
}

/** Bound a caller-supplied metric prefix to a safe metric-name token. */
function safePrefix(raw: string | undefined): string {
  return typeof raw === 'string' && /^[a-z][a-z0-9_]{0,31}$/.test(raw) ? raw : 'ashby';
}

/**
 * Build the scheduler. Nothing is armed until `start()`.
 */
export function createLoopScheduler(options: LoopSchedulerOptions): LoopSchedulerHandle {
  const setTimer = options.setTimer ?? ((fn, ms) => setTimeout(fn, ms));
  const clearTimer = options.clearTimer ?? ((h) => clearTimeout(h as ReturnType<typeof setTimeout>));
  const random = options.random ?? Math.random;
  const now = options.now ?? Date.now;
  const prefix = safePrefix(options.metricPrefix);
  const intervalMode = options.intervalMode ?? schedulerIntervalMode();
  const coalesceMs = typeof options.wakeCoalesceMs === 'number'
    && Number.isFinite(options.wakeCoalesceMs) && options.wakeCoalesceMs >= 0
    ? Math.min(Math.round(options.wakeCoalesceMs), 60_000)
    : DEFAULT_WAKE_COALESCE_MS;

  let started = false;
  let stopping = false;
  const timers = new Map<string, unknown>();
  const inFlight = new Set<Promise<void>>();
  const state = new Map<string, SchedulerLoopHealth>();
  const idle = new Map<string, number>();
  // M045 S3 bookkeeping for wake(). None of it changes a delay unless wake()
  // is called, so with no caller every timer is armed exactly as before.
  const byName = new Map<string, SchedulerLoopConfig>();
  const ceilings = new Map<string, number>();
  /** Identity + due time of the loop's ARMED (not yet fired) timer. */
  const armed = new Map<string, { token: object; dueAt: number; kind: 'timer' | 'wake' }>();
  /** Loops whose tick is running right now. */
  const ticking = new Set<string>();
  /** Loops woken while ticking: one re-run each, after the tick settles. */
  const rerun = new Set<string>();
  let unsubscribes: Array<() => void> = [];

  for (const loop of options.loops) {
    state.set(loop.name, {
      name: loop.name, running: false, lastTickAt: null, startedAt: null,
      ticks: 0, errors: 0, consecutiveErrors: 0,
    });
    idle.set(loop.name, 0);
    byName.set(loop.name, loop);
    ceilings.set(loop.name, effectiveIdleCeilingMs(loop, intervalMode));
  }

  const emit = (loop: string, kind: 'tick' | 'error' | 'started' | 'stopped', code?: string): void => {
    if (!options.onEvent) return;
    try { options.onEvent({ loop, kind, code }); } catch { /* observers never break the loop */ }
  };

  const isBeatLoop = (loop: SchedulerLoopConfig): boolean =>
    typeof loop.beatOffsetMs === 'number' && Number.isFinite(loop.beatOffsetMs);

  function schedule(loop: SchedulerLoopConfig, delayMs: number, kind: 'timer' | 'wake' = 'timer'): void {
    if (stopping) return;
    const token = {};
    const handle = setTimer(() => {
      // A timer that was replaced (by a wake) and still fired is stale: the
      // replacement owns this loop's next tick. Without this, a timer source
      // that cannot cancel would run the loop twice at once.
      if (armed.get(loop.name)?.token !== token) return;
      armed.delete(loop.name);
      ticking.add(loop.name);
      // Single-flight: the next tick is only scheduled after this one settles,
      // so a slow tick can never overlap itself.
      const p = runTick(loop).finally(() => { inFlight.delete(p); });
      inFlight.add(p);
    }, delayMs);
    if (handle && typeof handle.unref === 'function') handle.unref();
    timers.set(loop.name, handle);
    armed.set(loop.name, { token, dueAt: now() + delayMs, kind });
  }

  async function runTick(loop: SchedulerLoopConfig): Promise<void> {
    if (stopping) { ticking.delete(loop.name); return; }
    const s = state.get(loop.name)!;
    let didWork = false;
    try {
      didWork = await loop.tick();
      s.consecutiveErrors = 0;
      counter(`${prefix}_scheduler_tick`, 1, { loop: loop.name });
    } catch {
      // Sanitized: the error message is deliberately not captured or logged —
      // it can carry provider text. The counter is the signal: it writes a
      // warning with this loop's name (lib/metrics.ts `logCounter`).
      s.errors += 1;
      s.consecutiveErrors += 1;
      counter(`${prefix}_scheduler_tick_error`, 1, { loop: loop.name });
      emit(loop.name, 'error');
    } finally {
      s.ticks += 1;
      s.lastTickAt = new Date(now()).toISOString();
      ticking.delete(loop.name);
      emit(loop.name, 'tick');
    }

    // Back off when idle or erroring; return to the base cadence on real work.
    const idleCount = didWork && s.consecutiveErrors === 0
      ? 0
      : Math.min((idle.get(loop.name) ?? 0) + 1, 10);
    idle.set(loop.name, idleCount);

    // A wake that arrived DURING this tick: one re-run, after the coalescing
    // delay, unless this tick failed (a wake never shortens an error back-off).
    if (rerun.delete(loop.name) && s.consecutiveErrors === 0) {
      idle.set(loop.name, 0);
      schedule(loop, coalesceMs, 'wake');
      return;
    }

    if (isBeatLoop(loop)) {
      schedule(loop, nextBeatDelayMs(now(), loop.beatOffsetMs));
      return;
    }
    const dynamic = loop.intervalMsFor?.();
    const base = typeof dynamic === 'number' && Number.isFinite(dynamic) && dynamic > 0
      ? dynamic
      : loop.intervalMs;
    const delay = nextPollDelayMs(base, idleCount, random, ceilings.get(loop.name) ?? LEGACY_IDLE_CEILING_MS);
    schedule(loop, delay);
  }

  function wakeLoop(loopName: string): boolean {
    try {
      if (!started || stopping) return false;
      const loop = byName.get(loopName);
      if (!loop) return false;
      const s = state.get(loopName);
      // Never shorten an error back-off: a storm of wakes against a failing
      // dependency must not turn a 60 s back-off into a 5-per-second retry.
      if (!s || s.consecutiveErrors > 0) return false;
      idle.set(loopName, 0);
      if (ticking.has(loopName)) {
        rerun.add(loopName);
        return true;
      }
      const pending = armed.get(loopName);
      // Already due within the coalescing window (an earlier wake, or a timer
      // about to fire): keep it. This is what coalesces a burst.
      if (pending && pending.dueAt <= now() + coalesceMs) return true;
      const handle = timers.get(loopName);
      if (handle !== undefined) clearTimer(handle);
      armed.delete(loopName);
      schedule(loop, coalesceMs, 'wake');
      return true;
    } catch {
      return false;
    }
  }

  return {
    start(): void {
      if (started) return;
      started = true;
      stopping = false;
      for (const loop of options.loops) {
        const s = state.get(loop.name)!;
        s.running = true;
        // Stamped BEFORE the stagger is scheduled, so the grace window a health
        // check measures always covers the whole of that deliberate delay.
        s.startedAt = new Date(now()).toISOString();
        // Stagger the first tick so the loops (and multiple machines) do not
        // all fire together on boot.
        schedule(loop, isBeatLoop(loop)
          ? nextBeatDelayMs(now(), loop.beatOffsetMs)
          : Math.max(1, Math.round(loop.intervalMs * random())));
        emit(loop.name, 'started');
      }
      // Subscribe declared wake keys only while started. With LOOP_WAKE_MODE
      // off the bus delivers nothing, so this changes no timing by itself.
      for (const loop of options.loops) {
        for (const key of loop.wakeKeys ?? []) {
          unsubscribes.push(registerWake(key, () => { wakeLoop(loop.name); }));
        }
      }
      gauge(`${prefix}_scheduler_running`, 1);
    },
    async stop(): Promise<void> {
      if (!started || stopping) {
        stopping = true;
        // Still drain: stop() must be safe to call twice and must not resolve
        // while a tick is in flight.
        while (inFlight.size > 0) await Promise.allSettled([...inFlight]);
        return;
      }
      stopping = true;
      for (const unsubscribe of unsubscribes) {
        try { unsubscribe(); } catch { /* never block a stop */ }
      }
      unsubscribes = [];
      rerun.clear();
      armed.clear();
      for (const [name, handle] of timers) {
        clearTimer(handle);
        const s = state.get(name);
        if (s) s.running = false;
        emit(name, 'stopped');
      }
      timers.clear();
      while (inFlight.size > 0) {
        await Promise.allSettled([...inFlight]);
      }
      started = false;
      gauge(`${prefix}_scheduler_running`, 0);
    },
    running: () => started && !stopping,
    wake: wakeLoop,
    health: () => ({
      running: started && !stopping,
      loops: [...state.values()].map((s) => ({ ...s })),
    }),
  };
}

/**
 * Adapt a {@link QueueRunnerHandle} into a scheduler tick. Returns true when
 * the pass processed at least one job so the loop keeps the fast cadence.
 */
export function queueRunnerTick(runner: QueueRunnerHandle): () => Promise<boolean> {
  return async () => (await runner.tick()) > 0;
}

export type { QueueRunnerHandle, QueueHandler };
export { createQueueRunner };
