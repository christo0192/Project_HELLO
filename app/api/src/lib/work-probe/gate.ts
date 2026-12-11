/**
 * lib/work-probe/gate.ts: one runtime's loops under the work probe (M045 S4, design 1C).
 *
 * WHAT IT DOES. A gate wraps the tick of each loop it governs. The SCHEDULER IS NOT CHANGED: every
 * loop keeps its own timer, interval, jitter, back-off, ceiling and wake keys exactly as configured.
 * What changes is whether a tick that fires does its work (database requests) or returns at once:
 *
 *   runs (today's tick)          when the loop is booting (its first tick); when it was WOKEN (by the
 *                                probe reporting work for it, or by an in-process event on the wake
 *                                bus); while it is DRAINING (its last run did work, or its queue
 *                                runner still has jobs in flight: a full runner keeps polling at
 *                                today's cadence and claims as soon as a slot frees); after a failed
 *                                run (it retries as today); and on its SAFETY NET (no run for
 *                                `safetyNetMs`, default 10 min: right after a probe "no", or, as a
 *                                floor whatever the probe says, at the first timer tick 30 s later);
 *   returns false, no I/O        otherwise.
 *
 * NEW WORK INSIDE A GATED TICK NEEDS A PROBE KEY. A loop under the probe runs only when its key (or
 * an event) says so: if a change adds a new kind of work to a gated tick (a new queue, a new sweep),
 * add the key to migration 0192's work_probe and to the runtime's map in wiring.ts, or that work
 * waits for the safety floor. m045-s4-probe-runtimes.test.ts checks that every governed loop has a
 * key in its runtime's map.
 *
 * THE PROBE WAKES THROUGH THE SCHEDULER HANDLE, NOT THE BUS. `handle.wake(loop)` works whatever
 * LOOP_WAKE_MODE says (the bus switch only gates `wake-bus.wake()`), so `*_PROBE=on` is correct with
 * wakes on or off, and with SCHEDULER_INTERVAL_MODE legacy or honor: no combination of the switches
 * can leave a probe-driven loop without a way to run. In-process events reach a gated loop through
 * its own wake keys: the gate subscribes to the same keys, so an event both wakes the loop and marks
 * the tick as woken. With LOOP_WAKE_MODE=off the probe finds the work within `WORK_PROBE_MS`.
 *
 * FAIL-SAFE (design 1C). In every fallback each tick passes through: the runtime polls as with its
 * switch off (its timers run as configured; the instants can differ from a process that never had
 * the gate, by at most the loop's own idle ceiling, because a wake moves a loop's timer):
 *   failing   the last probe failed (any error, a slow or unreadable answer) or this runtime's map
 *             threw: until the next good answer. No work waits for the 3-error rule;
 *   silent    no probe answer for 3 probe intervals (30 s): the probe is not running or is backing off;
 *   degraded  the probe failed 3 times in a row (set by the runner, logged) until 5 successes in a row;
 *   miss      a SAFETY run, made right after the probe said "no work" for that loop, found work, and
 *             the loop was already SUSPECT from the previous safety run (two in a row: one alone is
 *             most often work that arrived between the probe's read and the run). While suspect, the
 *             loop's safety net is today's cadence (one probe interval under 60 s). A miss is for the
 *             life of the process: `work_probe_miss` with the loop name; a suspect logs
 *             `work_probe_miss_suspect`. A runtime in `miss` is no longer probed (runner.ts).
 *
 * OVER-REPORT. When a probe wake finds nothing and the runner is not busy (the probe saw work the
 * loop could not take: a scanner hold, a halted lane), the SAME report does not wake that loop again
 * for a cool-down that grows like the scheduler's own idle back-off (10, 20, 40 s) and is capped so
 * cool-down + one probe interval stays within today's 60 s ceiling. A different report, or NEW work in
 * a reported queue (`fresh`), wakes it at once. Logged once per episode: `work_probe_overreport`.
 *
 * BEAT LOOPS (design 1H). The safety runs of loops that write even when idle (the R1 status pass's
 * row lock on r1_settings, the recording reap's deletes) happen only in the 2 minutes after a
 * quarter-hour beat.
 *
 * SWITCH OFF. `wrap` returns each loop object itself and nothing is registered, read or timed: the
 * same loops and timers as before this slice (the only addition is one boot line).
 *
 * PRIVACY. Logs and snapshots carry runtime and loop names, modes and counts: never an id or a row.
 */

import type { LoopSchedulerHandle, SchedulerLoopConfig } from '../scheduler.js';
import { registerWake } from '../wake-bus.js';
import type { WorkProbeAnswer, WorkProbeParams } from './answer.js';
import { inBeatWindow } from './beat.js';
import { WORK_PROBE_FAILSAFE, type ProbeRuntime } from './config.js';

/**
 * A runtime's reading of one answer, per governed loop:
 *   a string, or {sig, fresh}   work for it: `sig` is a stable signature of what was reported; `fresh`
 *                               means new work since the previous answer (it overrides a cool-down);
 *   null                        no work for it (a "no": it may run its safety net now);
 *   false                       work that must wait (retention outside the beat): not a wake, and not
 *                               a "no" either, so it neither runs its safety net nor counts for a miss.
 * A governed loop missing from the map is treated as null.
 */
export type ProbeWorkValue = string | { sig: string; fresh?: boolean } | null | false;
export type ProbeWork = ReadonlyMap<string, ProbeWorkValue>;

export type ProbeGateMode = 'probe' | 'degraded' | 'miss';

type Reason = 'boot' | 'event' | 'probe' | 'safety' | 'floor' | 'follow' | 'pass';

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
  /** This runtime's reading of an answer. A throw counts as a failed probe for this runtime. */
  workOf: (answer: WorkProbeAnswer) => ProbeWork;
  /** The knobs the probe needs for this runtime's keys. */
  params?: WorkProbeParams;
  /** The queue names this runtime's runners serve (the probe checks each). */
  queueNames?: readonly string[];
  /** True while that loop's queue runner has jobs in flight (it keeps polling, never cools down). */
  busyOf?: (loopName: string) => boolean;
  /** Loops whose safety runs happen only in the beat window. */
  beatLoops?: readonly string[];
  /**
   * M045 S5b. When true, the safety FLOOR of a beat loop runs at its next timer tick even outside the
   * beat window (the beat stays the preference for answer-driven safety runs, never a reason to exceed
   * the floor). Default false: the S4 behaviour, used by the recording and R1 runtimes.
   */
  floorOutsideBeat?: boolean;
  safetyNetMs: number;
  /** The probe's cadence: no answer for 3 of these and every tick passes through (fail-safe). */
  probeMs: number;
  now?: () => number;
  log?: ProbeGateLog;
}

interface LoopState {
  booted: boolean;
  /** M045 S5b: a run of this loop is in flight (no probe wake is fired for it; `follow` continues it). */
  inFlight: boolean;
  pending: Reason | null;
  wokenSig: string | null;
  follow: boolean;
  lastRealAt: number;
  lastProbeNoAt: number | null;
  cooldownUntil: number;
  cooldownSig: string | null;
  overreports: number;
  overreportLogged: boolean;
  suspect: boolean;
  suspects: number;
  realTicks: number;
  skippedTicks: number;
}

export interface ProbeGateLoopSnapshot {
  name: string;
  booted: boolean;
  pending: string | null;
  follow: boolean;
  suspect: boolean;
  realTicks: number;
  skippedTicks: number;
}

export interface ProbeGateSnapshot {
  runtime: ProbeRuntime;
  mode: ProbeGateMode;
  /** When the mode last changed (ISO). */
  since: string;
  /** The last probe failed or the map threw: ticks pass through until the next good answer. */
  failing: boolean;
  /** Milliseconds since the last answer this gate received, or null before the first. */
  lastAnswerAgeMs: number | null;
  /** Safety runs that found work the probe had denied (suspects), over the life of the process. */
  suspects: number;
  loops: ProbeGateLoopSnapshot[];
}

export interface ProbeGate {
  readonly runtime: ProbeRuntime;
  readonly enabled: boolean;
  readonly params: WorkProbeParams;
  readonly queueNames: readonly string[];
  /** The governed loop, gated; any other loop (or every loop when off) unchanged. */
  wrap(loop: SchedulerLoopConfig): SchedulerLoopConfig;
  wrapAll(loops: SchedulerLoopConfig[]): SchedulerLoopConfig[];
  /** The scheduler the gated loops run in (the probe wakes through it). Subscribes the wake keys. */
  bind(handle: Pick<LoopSchedulerHandle, 'wake'>): void;
  /** One good probe answer (from the runner), stamped with the instant its request STARTED. */
  onAnswer(answer: WorkProbeAnswer, atMs: number): void;
  /** Fail-safe: the last probe failed (pass through until the next good answer). */
  setFailing(failing: boolean): void;
  /** Fail-safe 1, set by the runner (3 errors / 5 successes). */
  setDegraded(degraded: boolean): void;
  /** Whether this gate will use an answer (enabled, not stopped, not in `miss`). */
  wantsAnswers(): boolean;
  mode(): ProbeGateMode;
  /** No wake after this; unsubscribes the wake keys. Idempotent. */
  stop(): void;
  snapshot(): ProbeGateSnapshot;
}

/** Every tick function a gate made (tests and health use it to tell a gated loop from an ungated one). */
const gatedTicks = new WeakSet<object>();

/** True when this loop's tick is a probe gate's wrapper. */
export function isProbeGatedLoop(loop: Pick<SchedulerLoopConfig, 'tick'>): boolean {
  return gatedTicks.has(loop.tick);
}

/** The over-report cool-down after the n-th consecutive empty probe wake (n >= 1). */
export function overreportCooldownMs(n: number, probeMs: number): number {
  const cap = Math.max(0, WORK_PROBE_FAILSAFE.overreportCooldownMs - probeMs);
  return Math.min(WORK_PROBE_FAILSAFE.overreportFirstMs * 2 ** Math.max(0, Math.min(n - 1, 10)), cap);
}

const normalise = (v: ProbeWorkValue | undefined): { sig: string; fresh: boolean } | null | false => {
  if (v === undefined || v === null) return null;
  if (v === false) return false;
  return typeof v === 'string' ? { sig: v, fresh: false } : { sig: v.sig, fresh: v.fresh === true };
};

export function createProbeGate(options: ProbeGateOptions): ProbeGate {
  const governed = new Set(options.loops);
  const params = options.params ?? {};
  const queueNames = [...new Set(options.queueNames ?? [])];
  if (!options.enabled) {
    // Inert: nothing is registered, read or timed.
    const createdIso = new Date(0).toISOString();
    return {
      runtime: options.runtime,
      enabled: false,
      params,
      queueNames,
      wrap: (loop) => loop,
      wrapAll: (loops) => loops,
      bind: () => {},
      onAnswer: () => {},
      setFailing: () => {},
      setDegraded: () => {},
      wantsAnswers: () => false,
      mode: () => 'probe',
      stop: () => {},
      snapshot: () => ({ runtime: options.runtime, mode: 'probe', since: createdIso, failing: false, lastAnswerAgeMs: null, suspects: 0, loops: [] }),
    };
  }

  const clock = options.now ?? Date.now;
  const log: ProbeGateLog = options.log ?? (() => {});
  const safetyNetMs = options.safetyNetMs;
  const answerStaleMs = 3 * options.probeMs;
  /** While suspect, a loop's safety net is today's cadence: one probe interval under the 60 s ceiling. */
  const suspectNetMs = Math.max(1_000, WORK_PROBE_FAILSAFE.overreportCooldownMs - options.probeMs);
  const beatLoops = new Set(options.beatLoops ?? []);
  const states = new Map<string, LoopState>();
  const wakeKeys = new Map<string, readonly string[]>();
  let mode: ProbeGateMode = 'probe';
  let modeSince = clock();
  let failing = false;
  let mapperFailing = false;
  let handle: Pick<LoopSchedulerHandle, 'wake'> | null = null;
  let stopped = false;
  let lastAnswerAt: number | null = null;
  const createdAt = clock();
  let unsubscribes: Array<() => void> = [];

  const safeLog = (level: 'info' | 'warn', meta: { error_category: string; error_type: string; phase?: string }): void => {
    try { log(level, meta); } catch { /* a log line never breaks a loop */ }
  };
  const busy = (name: string): boolean => {
    try { return options.busyOf?.(name) === true; } catch { return false; }
  };
  const beatOk = (name: string, atMs: number): boolean => !beatLoops.has(name) || inBeatWindow(atMs);
  const netMs = (st: LoopState): number => (st.suspect ? Math.min(suspectNetMs, safetyNetMs) : safetyNetMs);
  const setMode = (next: ProbeGateMode): void => {
    if (mode === next) return;
    mode = next;
    modeSince = clock();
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

  /** The probe answered within 3 intervals (counted from this gate's creation until its first answer). */
  const probeAnswering = (now: number): boolean => now - (lastAnswerAt ?? createdAt) <= answerStaleMs;

  const wrap = (loop: SchedulerLoopConfig): SchedulerLoopConfig => {
    if (!governed.has(loop.name) || states.has(loop.name)) return loop;
    const st: LoopState = {
      booted: false, inFlight: false, pending: null, wokenSig: null, follow: false, lastRealAt: clock(), lastProbeNoAt: null,
      cooldownUntil: 0, cooldownSig: null, overreports: 0, overreportLogged: false, suspect: false, suspects: 0,
      realTicks: 0, skippedTicks: 0,
    };
    states.set(loop.name, st);
    wakeKeys.set(loop.name, loop.wakeKeys ?? []);
    const inner = loop.tick;
    const gated = async (): Promise<boolean> => {
      const now = clock();
      let reason: Reason | null;
      if (mode !== 'probe' || failing || mapperFailing || !probeAnswering(now)) reason = 'pass';
      else if (!st.booted) reason = 'boot';
      else if (st.pending !== null) reason = st.pending;
      else if (st.follow || busy(loop.name)) reason = 'follow';
      // The floor: no run for the safety net (plus the 30 s an answer-driven safety run gets to go
      // first), whatever the probe says: a key stuck at "waits". Not while suspect: then the probe
      // just said "no" for this loop and its answer-driven safety run is the evidence that counts.
      else if (!st.suspect && now - st.lastRealAt >= safetyNetMs + answerStaleMs
        && (options.floorOutsideBeat === true || beatOk(loop.name, now))) reason = 'floor'; // M045 S5b: floorOutsideBeat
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
      st.inFlight = true; // M045 S5b
      try {
        did = await inner();
      } catch (err) {
        // A failed run retries at the loop's next timer tick (after its error back-off), as today.
        st.follow = true;
        throw err;
      } finally {
        st.inFlight = false; // M045 S5b
      }
      const busyAfter = busy(loop.name);
      st.follow = did || busyAfter;
      if (did) {
        st.overreports = 0;
        st.cooldownSig = null;
        st.cooldownUntil = 0;
      }
      if (mode === 'probe' && reason !== 'pass' && !stopped) {
        if (reason === 'safety') {
          if (did && probeNoAt !== null && now - probeNoAt <= WORK_PROBE_FAILSAFE.missWindowMs) {
            st.suspects += 1;
            if (st.suspect) {
              setMode('miss');
              safeLog('warn', { error_category: 'work_probe_miss', error_type: loop.name, phase: options.runtime });
            } else {
              st.suspect = true;
              safeLog('info', { error_category: 'work_probe_miss_suspect', error_type: loop.name, phase: options.runtime });
            }
          } else if (!did) {
            st.suspect = false;
          }
        } else if (reason === 'probe' && !did && !busyAfter) {
          st.overreports += 1;
          st.cooldownUntil = clock() + overreportCooldownMs(st.overreports, options.probeMs);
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
    queueNames,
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
      lastAnswerAt = lastAnswerAt === null ? atMs : Math.max(lastAnswerAt, atMs);
      if (mode !== 'probe') return;
      let work: ProbeWork;
      try {
        work = options.workOf(answer);
        mapperFailing = false;
      } catch {
        // This runtime cannot read the answer: pass through (today's cadence) until it can.
        mapperFailing = true;
        return;
      }
      for (const [name, st] of states) {
        const v = normalise(work.get(name));
        if (v === false) continue; // work that waits: no wake, not a "no"
        if (v === null) {
          st.lastProbeNoAt = atMs;
          st.overreports = 0;
          st.overreportLogged = false;
          st.cooldownUntil = 0;
          st.cooldownSig = null;
          // The safety net, run right after a "no", so whatever it finds was there when the probe
          // looked (or arrived since): the evidence the miss rule weighs.
          if (st.booted && !st.inFlight && st.pending === null && !st.follow && !busy(name) // M045 S5b: !inFlight
            && atMs - st.lastRealAt >= netMs(st) && beatOk(name, atMs)) {
            fire(name, st, 'safety', null);
          }
          continue;
        }
        // Work: wake it, unless it is already due (booting, woken, draining or busy) or this same
        // report just found nothing (cool-down) and nothing new arrived. A pending safety run becomes
        // a probe wake.
        // M045 S5b: nor while its run is in flight: a wake then would queue a re-run 0.2 s after the run
        // ends, where today the next run starts one base interval later; `follow` (the run's own "did
        // work") decides the continuation, and the next answer wakes it if work is still reported.
        if (!st.booted || st.inFlight || st.follow || busy(name)) continue;
        if (st.pending !== null && st.pending !== 'safety') continue;
        if (!v.fresh && st.cooldownSig === v.sig && atMs < st.cooldownUntil) continue;
        fire(name, st, 'probe', v.sig);
      }
    },
    setFailing(next) {
      failing = next;
    },
    setDegraded(degraded) {
      if (mode === 'miss') return;
      setMode(degraded ? 'degraded' : 'probe');
    },
    wantsAnswers: () => !stopped && mode !== 'miss',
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
    snapshot: () => {
      const now = clock();
      return {
        runtime: options.runtime,
        mode,
        since: new Date(modeSince).toISOString(),
        failing: failing || mapperFailing,
        lastAnswerAgeMs: lastAnswerAt === null ? null : Math.max(0, now - lastAnswerAt),
        suspects: [...states.values()].reduce((n, st) => n + st.suspects, 0),
        loops: [...states.entries()].map(([name, st]) => ({
          name, booted: st.booted, pending: st.pending, follow: st.follow, suspect: st.suspect,
          realTicks: st.realTicks, skippedTicks: st.skippedTicks,
        })),
      };
    },
  };
}
