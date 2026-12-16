/**
 * lib/work-probe/config.ts: the work probe's switches and knobs (M045 S4, design 1C).
 *
 * SWITCHES, one per runtime, each exactly `on` or `off` (trimmed, lower-cased; the repo's on/off
 * convention: `true` and `1` are NOT accepted). Unset, empty or anything else is `off`: no probe
 * call and no gate around any loop, the same loops and timers as before this slice (the one
 * addition is a boot line). An unrecognised value is reported once at boot by name
 * (`lib/scheduler-modes.ts`) and means `off`.
 *
 *   ASHBY_PROBE         the Ashby loops (signal, questions, operation, reclaim, profile_sweep,
 *                       ashby-progress). The reconcile is not under the probe: its work is in
 *                       Ashby, not in our database. Nor is the TA feedback loop (0205), for the
 *                       same reason.
 *   R1_PROBE            r1-assessment, r1-status, r1-storage. Not r1-sweep (see lib/r1/runtime.ts).
 *   RECORDING_PROBE     recording-finalize, recording-sweep, recording-reclaim, recording-reap.
 *   WORKER_ORCH_PROBE   worker-orchestration-terminal-release. Not the reaper (see
 *                       lib/worker-orchestration-runtime.ts: one call does both its database half
 *                       and its Fly half, in a module this slice does not own).
 *
 *   PHONE_PROBE         (M045 S5b) every phone loop (due, dial, reclaim, maintain, the six sweeps,
 *                       reconcile). Declared in lib/phone-runtime/config.ts: the phone config
 *                       contract (phone-screening-config.test.ts) owns the PHONE_ prefix, so the
 *                       other names here do not start with it.
 *
 * KNOBS
 *   WORK_PROBE_MS             how often the probe asks (default 10 s, bounds 5 to 15 s).
 *   WORK_PROBE_SAFETY_NET_MS  the longest a probe-driven loop rests with nothing reported (default
 *                             10 min, bounds 1 to 15 min). Digits only; anything else is the default.
 *
 * Every other number here is a constant of the design (1C fail-safe), named so the tests can pin it.
 */

// The env-contract checker scans for `process.env.<VAR>` literals.
const _contractVisibleEnvReads = [
  process.env.ASHBY_PROBE,
  process.env.R1_PROBE,
  process.env.RECORDING_PROBE,
  process.env.WORKER_ORCH_PROBE,
  process.env.WORK_PROBE_MS,
  process.env.WORK_PROBE_SAFETY_NET_MS,
];
void _contractVisibleEnvReads;

/**
 * The runtimes the probe can drive. M045 S5b added `phone`: its switch PHONE_PROBE is declared (the
 * literal `process.env.PHONE_PROBE`) in lib/phone-runtime/config.ts, where the phone config
 * contract (phone-screening-config.test.ts) requires every PHONE_ variable to be read.
 */
export const PROBE_RUNTIMES = ['ashby', 'r1', 'recording', 'worker_orch', 'phone'] as const;
export type ProbeRuntime = (typeof PROBE_RUNTIMES)[number];

/** Each runtime's switch. */
export const PROBE_SWITCH_NAMES: Readonly<Record<ProbeRuntime, string>> = Object.freeze({
  ashby: 'ASHBY_PROBE',
  r1: 'R1_PROBE',
  recording: 'RECORDING_PROBE',
  worker_orch: 'WORKER_ORCH_PROBE',
  phone: 'PHONE_PROBE', // M045 S5b
});

export type ProbeSwitch = 'on' | 'off';

/** A switch's value: exactly `on` (case and surrounding space ignored) is on; anything else is off. */
export function probeSwitch(runtime: ProbeRuntime, source: NodeJS.ProcessEnv = process.env): ProbeSwitch {
  return (source[PROBE_SWITCH_NAMES[runtime]] ?? '').trim().toLowerCase() === 'on' ? 'on' : 'off';
}

export const WORK_PROBE_BOUNDS = Object.freeze({
  probeMs: { def: 10_000, min: 5_000, max: 15_000 },
  safetyNetMs: { def: 600_000, min: 60_000, max: 900_000 },
});

/** The fail-safe constants (design 1C). */
export const WORK_PROBE_FAILSAFE = Object.freeze({
  /** Consecutive probe errors that send every driven runtime back to today's cadence. */
  degradeAfterErrors: 3,
  /** Consecutive successes that bring them back under the probe. */
  restoreAfterSuccesses: 5,
  /** A safety run that finds work this soon after the probe said "no" for it is a suspect (two = miss). */
  missWindowMs: 30_000,
  /**
   * After a probe wake that found nothing while the runner was not busy (the probe reported work the
   * loop could not take: a scanner hold, a halted lane), the same report waits a cool-down before
   * it wakes that loop again: overreportFirstMs, doubling (10, 20, 40 s), capped so cool-down + one
   * probe interval stays within overreportCooldownMs, the 60 s ceiling every loop had before M045.
   * A different report, or new work in a reported queue, wakes it at once.
   */
  overreportFirstMs: 10_000,
  overreportCooldownMs: 60_000,
  /** One probe in this many also runs the two checks that read every Ashby link (once a minute). */
  fullEveryProbes: 6,
});

export interface WorkProbeConfig {
  probeMs: number;
  safetyNetMs: number;
}

function bounded(raw: string | undefined, bound: { def: number; min: number; max: number }): number {
  if (typeof raw !== 'string' || !/^\d{1,12}$/.test(raw.trim())) return bound.def;
  const n = Number(raw.trim());
  if (!Number.isSafeInteger(n)) return bound.def;
  return n < bound.min ? bound.min : n > bound.max ? bound.max : n;
}

export function loadWorkProbeConfig(source: NodeJS.ProcessEnv = process.env): WorkProbeConfig {
  return {
    probeMs: bounded(source.WORK_PROBE_MS, WORK_PROBE_BOUNDS.probeMs),
    safetyNetMs: bounded(source.WORK_PROBE_SAFETY_NET_MS, WORK_PROBE_BOUNDS.safetyNetMs),
  };
}

/** The switch names with a value other than unset, empty, `on` or `off` (for the boot warning). */
export function unrecognisedProbeSwitches(source: NodeJS.ProcessEnv = process.env): string[] {
  return PROBE_RUNTIMES
    .map((r) => PROBE_SWITCH_NAMES[r])
    .filter((name) => {
      const raw = (source[name] ?? '').trim().toLowerCase();
      return raw !== '' && raw !== 'on' && raw !== 'off';
    });
}
