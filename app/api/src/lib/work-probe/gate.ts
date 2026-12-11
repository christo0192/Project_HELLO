/**
 * lib/work-probe/gate.ts: one runtime's loops under the work probe (M045 S4, design 1C).
 *
 * WHAT IT DOES. A gate wraps the tick of each loop it governs. The SCHEDULER IS NOT CHANGED: every
 * loop keeps its own timer, interval, jitter, back-off, ceiling and wake keys exactly as configured.
 * What changes is whether a tick that fires does its work (database requests) or returns at once:
 *
 *   runs (today's tick)          when the loop is booting (its first tick), when it was WOKEN (by the
 *                                probe reporting work for it, or by an in-process event on the wake
 *                                bus), when its last run did work (it keeps draining at today's
 *                                cadence), when its last run failed (it retries as today), or when
 *                                its SAFETY NET is due (no run for `safetyNetMs`, default 10 min);
 *   returns false, no I/O        otherwise.
 *
 * A tick that returns at once is free: no request, no write. So a probe-driven runtime makes no
 * request while idle except the probe's own (one per 10 s for the whole process).
 *
 * THE PROBE WAKES THROUGH THE SCHEDULER HANDLE, NOT THE BUS. `handle.wake(loop)` works whatever
 * LOOP_WAKE_MODE says (the bus switch only gates `wake-bus.wake()`), so `*_PROBE=on` is correct with
 * wakes on or off, and with SCHEDULER_INTERVAL_MODE legacy or honor: no combination of the three
 * switches can leave a probe-driven loop without a way to run (the probe's wake, its own timer for
 * follow-ups and the safety net, and, with LOOP_WAKE_MODE=on, the events it subscribes to).
 * In-process events reach a gated loop through its own wake keys: the gate subscribes to the same
 * keys, so an event both wakes the loop (the scheduler's subscription) and marks the tick as woken
 * (the gate's). With LOOP_WAKE_MODE=off no event is delivered and the probe finds the work within
 * `WORK_PROBE_MS` instead.
 *
 * FAIL-SAFE (design 1C). In every fallback each tick passes through, so the runtime behaves exactly
 * as with its switch off (same timers, same requests):
 *   silent    no probe answer for 3 probe intervals (30 s): the probe is not running, is backing off
 *             or was never started. Ends by itself with the next answer;
 *   degraded  the probe failed 3 times in a row (set by the runner) until it succeeds 5 times in a row;
 *   miss      a SAFETY-NET tick, run right after the probe said "no work" for that loop, found work:
 *             the probe's copy of the claim is narrower than the claim. For the life of the process.
 *             Logged once: `work_probe_miss` with the loop name.
 *
 * OVER-REPORT. When a probe wake finds nothing (the probe saw work the loop could not take: a scanner
 * hold, a full runner, a halted lane), the SAME report does not wake that loop again for 60 s (the
 * ceiling every loop had before M045), so a key that over-reports can never make a loop run more
 * often than today. A different report (new work) wakes it at once. Logged once per episode:
 * `work_probe_overreport` with the loop name.
 *
 * SWITCH OFF. `wrap` returns each loop object itself, unchanged, and nothing is registered, read or
 * timed: today's behaviour, byte for byte.
 *
 * PRIVACY. Logs carry the runtime and loop names only: never an id, a queue payload or a row.
 */

import type { LoopSchedulerHandle, SchedulerLoopConfig } from '../scheduler.js';
import { registerWake } from '../wake-bus.js';
import type { WorkProbeAnswer, WorkProbeParams } from './answer.js';
import { WORK_PROBE_FAILSAFE, type ProbeRuntime } from './config.js';

/**
 * A runtime's reading of one answer, per governed loop:
 *   a string   work for it (a stable signature of what was reported: wake it);
 *   null       no work for it (a "no": it may run its safety net now);
 *   false      work that must wait (for example retention outside the shared beat): not a wake,
 *              and not a "no" either, so it neither runs its safety net nor can count as a miss.
 * A governed loop missing from the map is treated as null.
 */
export type ProbeWork = ReadonlyMap<string, string | null | false>;

export type ProbeGateMode = 'probe' | 'degraded' | 'miss';

type Reason = 'boot' | 'event' | 'probe' | 'safety' | 'follow' | 'pass';

export type ProbeGateLog = (
  level: 'info' | 'warn',
  meta: { error_category: string; error_type: string; phase?: string },
) => void;

export interface ProbeGateOptions {
  runtime: ProbeRuntime;
  /** The runtime's switch. Off: the gate is inert (see the header). */
  enabled: boolean;
  /** The loops under the probe. Any other loop given to `wrap` is returned unchanged. */
  loops: readonly string[];
  /** This runtime's reading of an answer. Must not throw; a throw counts as "no work" for nobody. */
  workOf: (answer: WorkProbeAnswer) => ProbeWork;
  /** The knobs the probe needs for this runtime's keys. */
  params?: WorkProbeParams;
  safetyNetMs: number;
  /** The probe's cadence: no answer for 3 of these and every tick passes through (fail-safe). */
  probeMs: number;
  now?: () => number;
  log?: ProbeGateLog;
}

interface LoopState {
  booted: boolean;
  pending: Reason | null;
  /** The signature that caused a pending probe wake. */
  wokenSig: string | null;
  follow: boolean;
  lastRealAt: number;
  lastProbeNoAt: number | null;
  cooldownUntil: number;
  cooldownSig: string | null;
  overreportLogged: boolean;
  realTicks: number;
  skippedTicks: number;
}

export interface ProbeGateLoopSnapshot {
  name: string;
  booted: boolean;
  pending: string | null;
  follow: boolean;
  realTicks: number;
  skippedTicks: number;
}

export interface ProbeGate {
  readonly runtime: ProbeRuntime;
  readonly enabled: boolean;
  readonly params: WorkProbeParams;
  /** The governed loop, gated; any other loop (or every loop when off) unchanged. */
  wrap(loop: SchedulerLoopConfig): SchedulerLoopConfig;
  wrapAll(loops: SchedulerLoopConfig[]): SchedulerLoopConfig[];
  /** The scheduler the gated loops run in (the probe wakes through it). Subscribes the wake keys. */
  bind(handle: Pick<LoopSchedulerHandle, 'wake'>): void;
  /** One successful probe answer (from the runner). */
  onAnswer(answer: WorkProbeAnswer, atMs: number): void;
  /** Fail-safe 1, set by the runner. */
  setDegraded(degraded: boolean): void;
  mode(): ProbeGateMode;
  /** No wake after this; unsubscribes the wake keys. Idempotent. */
  stop(): void;
  snapshot(): { runtime: ProbeRuntime; mode: ProbeGateMode; loops: ProbeGateLoopSnapshot[] };
}

/** Every tick function a gate made (tests and health use it to tell a gated loop from an ungated one). */
const gatedTicks = new WeakSet<object>();

/** True when this loop's tick is a probe gate's wrapper. */
export function isProbeGatedLoop(loop: Pick<SchedulerLoopConfig, 'tick'>): boolean {
  return gatedTicks.has(loop.tick);
}

export function createProbeGate(options: ProbeGateOptions): ProbeGate {
  const governed = new Set(options.loops);
  const params = options.params ?? {};
  if (!options.enabled) {
    // Inert: nothing is registered, read or timed.
    return {
      runtime: options.runtime,
      enabled: false,
      params,
      wrap: (loop) => loop,
      wrapAll: (loops) => loops,
      bind: () => {},
      onAnswer: () => {},
      setDegraded: () => {},
      mode: () => 'probe',
      stop: () => {},
      snapshot: () => ({ runtime: options.runtime, mode: 'probe', loops: [] }),
    };
  }

  const clock = options.now ?? Date.now;
  const log: ProbeGateLog = options.log ?? (() => {});
  const safetyNetMs = options.safetyNetMs;
  const answerStaleMs = 3 * options.probeMs;
  const states = new Map<string, LoopState>();
  const wakeKeys = new Map<string, readonly string[]>();
  let mode: ProbeGateMode = 'probe';
  let handle: Pick<LoopSchedulerHandle, 'wake'> | null = null;
  let stopped = false;
  let lastAnswerAt: number | null = null;
  const createdAt = clock();
  let unsubscribes: Array<() => void> = [];

  const safeLog = (level: 'info' | 'warn', meta: { error_category: string; error_type: string; phase?: string }): void => {
    try { log(level, meta); } catch { /* a log line never breaks a loop */ }
  };

  const fire = (name: string, st: LoopState, reason: Reason, sig: string | null): void => {
    st.pending = reason;
    st.wokenSig = sig;
    if (stopped || handle === null) return;
    try {
      // False (stopping, error back-off): the mark stays and the loop's next timer tick runs it.
      handle.wake(name);
    } catch {
      /* never throws */
    }
  };

  const enterMiss = (loopName: string): void => {
    if (mode === 'miss') return;
    mode = 'miss';
    safeLog('warn', { error_category: 'work_probe_miss', error_type: loopName, phase: options.runtime });
  };

  /** The probe answered within 3 intervals (counted from this gate's creation until its first answer). */
  const probeAnswering = (now: number): boolean => now - (lastAnswerAt ?? createdAt) <= answerStaleMs;

  const wrap = (loop: SchedulerLoopConfig): SchedulerLoopConfig => {
    if (!governed.has(loop.name) || states.has(loop.name)) return loop;
    const st: LoopState = {
      booted: false, pending: null, wokenSig: null, follow: false, lastRealAt: clock(), lastProbeNoAt: null,
      cooldownUntil: 0, cooldownSig: null, overreportLogged: false, realTicks: 0, skippedTicks: 0,
    };
    states.set(loop.name, st);
    wakeKeys.set(loop.name, loop.wakeKeys ?? []);
    const inner = loop.tick;
    const gated = async (): Promise<boolean> => {
      const now = clock();
      let reason: Reason | null;
      if (mode !== 'probe' || !probeAnswering(now)) reason = 'pass';
      else if (!st.booted) reason = 'boot';
      else if (st.pending !== null) reason = st.pending;
      else if (st.follow) reason = 'follow';
      else reason = null;
      if (reason === null) {
        st.skippedTicks += 1;
        return false;
      }
      const wokenSig = st.wokenSig;
      const probeNoAt = st.lastProbeNoAt;
      st.pending = null;
      st.wokenSig = null;
      st.booted = true;
      st.lastRealAt = now;
      st.realTicks += 1;
      let did: boolean;
      try {
        did = await inner();
      } catch (err) {
        // A failed run retries at the loop's next timer tick (after its error back-off), as today.
        st.follow = true;
        throw err;
      }
      st.follow = did;
      if (mode === 'probe' && reason !== 'pass' && !stopped) {
        if (reason === 'safety' && did && probeNoAt !== null && now - probeNoAt <= WORK_PROBE_FAILSAFE.missWindowMs) {
          enterMiss(loop.name);
        } else if (reason === 'probe' && !did) {
          st.cooldownUntil = clock() + WORK_PROBE_FAILSAFE.overreportCooldownMs;
          st.cooldownSig = wokenSig;
          if (!st.overreportLogged) {
            st.overreportLogged = true;
            safeLog('info', { error_category: 'work_probe_overreport', error_type: loop.name, phase: options.runtime });
          }
        }
      }
      return did;
    };
    gatedTicks.add(gated);
    return { ...loop, tick: gated };
  };

  return {
    runtime: options.runtime,
    enabled: true,
    params,
    wrap,
    wrapAll: (loops) => loops.map(wrap),
    bind(h) {
      if (handle !== null || stopped) return;
      handle = h;
      for (const [name, keys] of wakeKeys) {
        const st = states.get(name);
        if (!st) continue;
        for (const key of keys) {
          // Delivered only with LOOP_WAKE_MODE=on, in the same delivery as the scheduler's own
          // subscription: the tick that wake causes is a woken one. An event outranks a safety mark.
          unsubscribes.push(registerWake(key as Parameters<typeof registerWake>[0], () => {
            if (!stopped && mode === 'probe') st.pending = 'event';
          }));
        }
      }
    },
    onAnswer(answer, atMs) {
      if (stopped) return;
      lastAnswerAt = atMs;
      if (mode !== 'probe') return;
      let work: ProbeWork;
      try {
        work = options.workOf(answer);
      } catch {
        return;
      }
      for (const [name, st] of states) {
        const sig = work.get(name) ?? null;
        if (sig === false) continue; // work that waits: no wake, not a "no"
        if (sig === null) {
          st.lastProbeNoAt = atMs;
          st.overreportLogged = false;
          st.cooldownUntil = 0;
          st.cooldownSig = null;
          // The safety net, run right after a "no", so whatever it finds was there when the probe
          // looked (or arrived in the last few hundred milliseconds): the miss rule's evidence.
          if (st.booted && st.pending === null && !st.follow && atMs - st.lastRealAt >= safetyNetMs) {
            fire(name, st, 'safety', null);
          }
          continue;
        }
        // Work: wake it, unless it is already due (booting, woken, draining) or this same report
        // just found nothing (over-report cool-down). A pending safety run becomes a probe wake.
        if (!st.booted || st.follow) continue;
        if (st.pending !== null && st.pending !== 'safety') continue;
        if (st.cooldownSig === sig && atMs < st.cooldownUntil) continue;
        fire(name, st, 'probe', sig);
      }
    },
    setDegraded(degraded) {
      if (mode === 'miss') return;
      mode = degraded ? 'degraded' : 'probe';
    },
    mode: () => mode,
    stop() {
      if (stopped) return;
      stopped = true;
      handle = null;
      for (const u of unsubscribes) {
        try { u(); } catch { /* never block a stop */ }
      }
      unsubscribes = [];
    },
    snapshot: () => ({
      runtime: options.runtime,
      mode,
      loops: [...states.entries()].map(([name, st]) => ({
        name, booted: st.booted, pending: st.pending, follow: st.follow, realTicks: st.realTicks, skippedTicks: st.skippedTicks,
      })),
    }),
  };
}
