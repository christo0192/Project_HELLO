/**
 * lib/phone-runtime/probe.ts — the phone loops under the work probe (M045 S5b, design 1C/1D).
 *
 * ── SWITCH OFF (THE DEFAULT): NOTHING HERE DOES ANYTHING ──────────────
 * `PHONE_PROBE` unset, empty or anything but `on`: `wrap` returns the very loop objects it was
 * given, no gate exists, no lease is tracked for release and no request is made. The phone runtime
 * is byte-for-byte today's: same timers, same requests, same log lines.
 *
 * ── SWITCH ON ─────────────────────────────────────────────────────────
 * Every phone loop is wrapped twice, and the scheduler is NOT changed:
 *
 *   outer   what the SCHEDULER sees. When the tick ran, today's answer of that tick (so the timer
 *           cadence of a loop that runs is exactly today's: the due pass and the reclaim still hold
 *           their base cadence while they run, the dial queue and maintenance still back off).
 *           When the gate skipped the tick, the answer that loop gives today when it has nothing
 *           to do (`PHONE_LOOP_IDLE_ANSWER`), so its timers fire at today's instants and a skipped
 *           tick is free: no request, no write, and the health view still sees the loop tick.
 *   gate    the work-probe gate (lib/work-probe/gate.ts): runs the tick when the probe reports work
 *           for the loop, when an in-process event wakes it (PHONE_WAKE_MODE), while it keeps
 *           finding work, after a failure, at boot and on the safety net; skips it otherwise. In
 *           every fail-safe (the probe silent, degraded, or a miss) it runs every tick: the
 *           runtime is then today's.
 *   inner   the loop's own tick, unchanged. It tells the gate what it really DID through
 *           `didWork` (a due pass that offered a row, a sweep that changed a row, a reconcile that
 *           examined an attempt), which is not always what it tells the scheduler (the due pass
 *           holds its cadence even when it found nothing, as the reconnect bound requires).
 *
 * So a phone loop runs exactly as often as today while it has work (the dial pace is unchanged),
 * and only on the probe's word, an event or the safety net while it has none.
 *
 * ── PROBE-THEN-CLAIM ──────────────────────────────────────────────────
 * A sweep's tick claims its lease (`claim_phone_sweep`, a write) as its first act. Under the gate
 * the tick runs only when woken, so an idle sweep claims nothing and writes nothing. The leases a
 * process holds are released when it stops (`release_phone_sweep`, 0193), so the next process
 * after a deploy does not wait out the 240 s TTL. A crash still leaves the lease to its TTL, as
 * today.
 *
 * PRIVACY. Nothing here reads or forwards a row: loop names, sweep names and booleans only.
 */

import type { SupabaseClient } from '@supabase/supabase-js';
import type { LoopSchedulerHandle, SchedulerLoopConfig } from '../scheduler.js';
import {
  PHONE_BEAT_LOOPS,
  PHONE_PROBE_LOOPS,
  loadWorkProbeConfig,
  phoneProbeWork,
  probeGateFor,
  probeSwitch,
  type ProbeGate,
  type ProbeGateLog,
  type WorkProbeParams,
} from '../work-probe/index.js';

/**
 * The answer each phone loop gives the scheduler TODAY when it ran and had nothing to do
 * (runtime.ts): the due pass, the reclaim and the six claimed sweeps hold their base cadence
 * (HOLD_BASE_CADENCE), the dial queue, maintenance and the reconcile let it back off. A tick the
 * gate skips answers the same, so the loop's timers fire at exactly today's instants.
 */
export const PHONE_LOOP_IDLE_ANSWER: Readonly<Record<(typeof PHONE_PROBE_LOOPS)[number], boolean>> = Object.freeze({
  'phone-dial': false,
  'phone-due': true,
  'phone-reclaim': true,
  'phone-maintain': false,
  'phone-dayroll': true,
  'phone-sameday': true,
  'phone-orphansess': true,
  'phone-stranded': true,
  'phone-recstrand': true,
  'phone-partial-finalize': true,
  'phone-reconcile': false,
});

export interface PhoneProbe {
  /** True when PHONE_PROBE is exactly `on`. */
  readonly enabled: boolean;
  /** The gate, for the work probe and the health view; null when the switch is off. */
  readonly gate: ProbeGate | null;
  /** Wrap the loops (the very same array and objects when the switch is off). */
  wrap(loops: SchedulerLoopConfig[]): SchedulerLoopConfig[];
  /** Bind the scheduler the gated loops run in (a no-op when off). */
  bind(handle: Pick<LoopSchedulerHandle, 'wake'>): void;
  /** A tick body records whether it did real work this run (read only when on). */
  didWork(loop: string, work: boolean): void;
  /** A sweep's claim came back `mine`: release it on stop (tracked only when on). */
  noteSweepHeld(sweep: string): void;
  /** No probe wake after this (the first step of the runtime's stop). Idempotent. */
  stopGate(): void;
  /**
   * After the scheduler has stopped: hand back every sweep lease this process claimed. Never
   * throws; resolves with the number of leases the database released. A no-op when off.
   */
  releaseHeldSweeps(): Promise<number>;
}

export interface PhoneProbeOptions {
  /** Where PHONE_PROBE and the probe knobs are read (default `process.env`). */
  source?: NodeJS.ProcessEnv;
  /** The client the release call uses. */
  client: unknown;
  /** This process's sweep-lease owner (`phone-<pid>-<random>`, runtime.ts). */
  owner: string;
  /** The phone-dial runner's queues (the probe checks each by name). */
  queues: readonly string[];
  /** True while the phone-dial runner has jobs in flight (that loop keeps today's cadence). */
  busyOf?: (loop: string) => boolean;
  /** The due pass's own IST window predicate. */
  windowOpen: (at: Date) => boolean;
  /** Whether the reconcile sweep can run at all (its master switch and credentials). */
  reconcileActive: () => boolean;
  /** The knobs the phone keys need (computed only when the switch is on). */
  params: () => WorkProbeParams;
  now?: () => number;
  log?: ProbeGateLog;
}

const INERT: Omit<PhoneProbe, 'wrap'> = Object.freeze({
  enabled: false,
  gate: null,
  bind: () => {},
  didWork: () => {},
  noteSweepHeld: () => {},
  stopGate: () => {},
  releaseHeldSweeps: async () => 0,
});

export function createPhoneProbe(options: PhoneProbeOptions): PhoneProbe {
  const source = options.source ?? process.env;
  if (probeSwitch('phone', source) !== 'on') {
    // Off: identity, nothing tracked, nothing read.
    return { ...INERT, wrap: (loops) => loops };
  }

  const config = loadWorkProbeConfig(source);
  const gate = probeGateFor('phone', {
    loops: PHONE_PROBE_LOOPS,
    queueNames: options.queues,
    ...(options.busyOf ? { busyOf: options.busyOf } : {}),
    // The seven sweeps that claim a lease (a write) take their safety runs on the shared beat.
    beatLoops: PHONE_BEAT_LOOPS,
    workOf: phoneProbeWork({
      queues: options.queues,
      windowOpen: options.windowOpen,
      reconcileActive: options.reconcileActive(),
      bucketMs: config.probeMs,
      ...(options.now ? { now: options.now } : {}),
    }),
    params: options.params(),
    source,
    ...(options.now ? { now: options.now } : {}),
    ...(options.log ? { log: options.log } : {}),
  });

  const governed = new Set<string>(PHONE_PROBE_LOOPS);
  const recorded = new Map<string, boolean>();
  const held = new Set<string>();

  const wrapOne = (loop: SchedulerLoopConfig): SchedulerLoopConfig => {
    if (!governed.has(loop.name)) return loop;
    const idleAnswer = (PHONE_LOOP_IDLE_ANSWER as Readonly<Record<string, boolean>>)[loop.name] ?? false;
    const inner = loop.tick;
    // The scheduler is single-flight per loop, so one pair of flags per loop is enough.
    let ran = false;
    let answer = false;
    const gated = gate.wrap({
      ...loop,
      tick: async () => {
        ran = true;
        recorded.delete(loop.name);
        answer = await inner();
        // What the run really did, for the gate; a loop that records nothing did what it told the
        // scheduler (the dial queue: a job claimed).
        return recorded.get(loop.name) ?? answer;
      },
    });
    return {
      ...gated,
      tick: async () => {
        ran = false;
        await gated.tick();
        return ran ? answer : idleAnswer;
      },
    };
  };

  return {
    enabled: true,
    gate,
    wrap: (loops) => loops.map(wrapOne),
    bind: (handle) => gate.bind(handle),
    didWork: (loop, work) => {
      recorded.set(loop, work);
    },
    noteSweepHeld: (sweep) => {
      held.add(sweep);
    },
    stopGate: () => gate.stop(),
    async releaseHeldSweeps(): Promise<number> {
      const sweeps = [...held];
      held.clear();
      const client = options.client as Partial<Pick<SupabaseClient, 'rpc'>> | null;
      if (sweeps.length === 0 || client === null || typeof client?.rpc !== 'function') return 0;
      const settled = await Promise.allSettled(
        sweeps.map(async (sweep) => {
          const { data, error } = await (client as Pick<SupabaseClient, 'rpc'>).rpc('release_phone_sweep', {
            p_sweep: sweep,
            p_owner: options.owner,
          });
          return !error && (data as { released?: unknown } | null)?.released === true;
        }),
      );
      return settled
        .filter((s): s is PromiseFulfilledResult<boolean> => s.status === 'fulfilled')
        .filter(({ value: released }) => released).length;
    },
  };
}
