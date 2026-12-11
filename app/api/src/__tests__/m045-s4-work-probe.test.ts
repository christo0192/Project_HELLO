/**
 * M045 S4: the work probe drives the loops (design 1C, 1D). Every timer is injected and the clock is
 * fake: nothing here sleeps, nothing reaches a database.
 *
 * What is pinned:
 *  - the switches (exactly on / off) and the knobs' bounds; the boot line;
 *  - the answer is read strictly: unreadable or partial = an error;
 *  - SWITCH OFF: a gate returns every loop object itself; with the same jitter the scheduler arms
 *    the same delays and calls the same ticks at the same instants as with no gate at all;
 *  - the delay from "work exists" to "its loop runs": after <= today, for every interval in use,
 *    under every combination of SCHEDULER_INTERVAL_MODE and LOOP_WAKE_MODE;
 *  - an idle hour, today against the probe: loop requests and writes, per runtime (requirement 5);
 *  - a loop that finds work keeps draining at today's cadence;
 *  - FAIL-SAFE: 3 probe errors in a row -> degraded (today's cadence, identical tick instants) until
 *    5 successes; no answer for 30 s -> pass-through; a safety-net run that finds work the probe
 *    denied -> `work_probe_miss`, today's cadence for good; an over-reporting key wakes a loop no
 *    more than once a minute;
 *  - stop: no wake once stop begins, an in-flight probe answer is dropped, nothing left armed.
 */

import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  createLoopScheduler,
  LEGACY_IDLE_CEILING_MS,
  type SchedulerLoopConfig,
  type SchedulerIntervalMode,
} from '../lib/scheduler.js';
import { resetWakeBusForTests, wake } from '../lib/wake-bus.js';
import {
  WORK_PROBE_BOUNDS,
  WORK_PROBE_FAILSAFE,
  createProbeGate,
  createWorkProbe,
  inBeatWindow,
  isProbeGatedLoop,
  overreportCooldownMs,
  loadWorkProbeConfig,
  parseWorkProbeAnswer,
  probeGateFor,
  probeJitter,
  probeRequestBody,
  probeSwitch,
  unrecognisedProbeSwitches,
  type ProbeGate,
  type WorkProbeAnswer,
} from '../lib/work-probe/index.js';
import { describeWorkProbeModes, logSchedulerModes } from '../lib/scheduler-modes.js';

// ── Harness ────────────────────────────────────────────────────────────────

async function settle(): Promise<void> {
  for (let i = 0; i < 20; i++) await Promise.resolve();
}

/** A fake clock with cancellable timers, fired in due order. */
function fakeClock(startMs = Date.UTC(2026, 11, 12, 0, 0, 7)) {
  let t = startMs;
  let seq = 0;
  const pending = new Map<number, { fn: () => void; at: number }>();
  return {
    setTimer: (fn: () => void, ms: number) => {
      const id = ++seq;
      pending.set(id, { fn, at: t + ms });
      return { id, unref: () => {} };
    },
    clearTimer: (h: unknown) => { pending.delete((h as { id: number }).id); },
    now: () => t,
    pendingCount: () => pending.size,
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

function seeded(seed = 4242): () => number {
  let s = seed >>> 0;
  return () => {
    s = (Math.imul(s, 1664525) + 1013904223) >>> 0;
    return s / 4294967296;
  };
}

/**
 * The database of the test: per loop, units of work, whether the probe's copy of the loop's claim
 * sees them, how many requests one run of the loop makes and how many of them write.
 */
interface LoopSpec {
  name: string;
  intervalMs: number;
  idleCeilingMs?: number;
  wakeKeys?: SchedulerLoopConfig['wakeKeys'];
  requests?: number;
  /** Requests an idle run makes that write a row (a lease, a stamp, an enqueued job). */
  idleWrites?: number;
  batch?: number;
}

function world(specs: LoopSpec[]) {
  const work = new Map<string, number>(specs.map((s) => [s.name, 0]));
  const hidden = new Set<string>();
  const runs: Array<{ name: string; at: number; found: boolean }> = [];
  let requests = 0;
  let writes = 0;
  return {
    work,
    hidden,
    runs,
    totals: () => ({ requests, writes }),
    loops(clock: { now: () => number }): SchedulerLoopConfig[] {
      return specs.map((s) => ({
        name: s.name,
        intervalMs: s.intervalMs,
        ...(s.idleCeilingMs ? { idleCeilingMs: s.idleCeilingMs } : {}),
        ...(s.wakeKeys ? { wakeKeys: s.wakeKeys } : {}),
        tick: async () => {
          requests += s.requests ?? 1;
          const n = work.get(s.name) ?? 0;
          const take = Math.min(n, s.batch ?? 1);
          work.set(s.name, n - take);
          if (take === 0) writes += s.idleWrites ?? 0;
          runs.push({ name: s.name, at: clock.now(), found: take > 0 });
          return take > 0;
        },
      }));
    },
    /** The probe's answer: the worker group's app list stands for "loops with visible work". */
    answer(): unknown {
      return {
        v: 1,
        worker_terminal_leases: [...work].filter(([n, c]) => c > 0 && !hidden.has(n)).map(([n]) => n),
      };
    },
  };
}

const LOG: Array<[string, Record<string, unknown>]> = [];
const log = (level: 'info' | 'warn', meta: Record<string, unknown>): void => { LOG.push([level, meta]); };

/** A gate over the world's loops (the worker group carries the test's "which loop has work"). */
function gateFor(names: string[], clock: { now: () => number }, enabled = true): ProbeGate {
  return createProbeGate({
    runtime: 'worker_orch',
    enabled,
    loops: names,
    workOf: (a: WorkProbeAnswer) => new Map(names.map((n) => [n, a.worker?.terminalLeases.has(n) ? `work:${n}` : null])),
    safetyNetMs: 600_000,
    probeMs: 10_000,
    now: clock.now,
    log,
  });
}

interface Rig {
  clock: ReturnType<typeof fakeClock>;
  w: ReturnType<typeof world>;
  gate: ProbeGate;
  scheduler: ReturnType<typeof createLoopScheduler>;
  probe: ReturnType<typeof createWorkProbe>;
  probeCalls: () => number;
  failNext: (n: number) => void;
}

function rig(specs: LoopSpec[], opts: { probe?: boolean; gate?: boolean; noGate?: boolean; mode?: SchedulerIntervalMode; seed?: number } = {}): Rig {
  const clock = fakeClock();
  const w = world(specs);
  const gate = gateFor(specs.map((s) => s.name), clock, opts.gate ?? true);
  const scheduler = createLoopScheduler({
    // noGate: the loops exactly as the runtime builds them, no gate code in the path at all.
    loops: opts.noGate ? w.loops(clock) : gate.wrapAll(w.loops(clock)),
    setTimer: clock.setTimer,
    clearTimer: clock.clearTimer,
    now: clock.now,
    random: seeded(opts.seed ?? 4242),
    intervalMode: opts.mode ?? 'legacy',
  });
  gate.bind(scheduler);
  let calls = 0;
  let failures = 0;
  const probe = opts.probe === false ? null : createWorkProbe({
    gates: [gate],
    rpc: async () => {
      calls += 1;
      if (failures > 0) {
        failures -= 1;
        return { data: null, error: { message: 'x' } };
      }
      return { data: w.answer(), error: null };
    },
    config: { probeMs: 10_000, safetyNetMs: 600_000 },
    log,
    scheduler: { setTimer: clock.setTimer, clearTimer: clock.clearTimer, now: clock.now, random: seeded(99) },
  });
  scheduler.start();
  probe?.start();
  return { clock, w, gate, scheduler, probe, probeCalls: () => calls, failNext: (n) => { failures = n; } };
}

/** Run until the loop's next run that finds work; the delay from now. */
async function delayUntilFound(r: Rig, name: string, limitMs = 30 * 60_000): Promise<number> {
  const start = r.clock.now();
  const before = r.w.runs.length;
  for (let waited = 0; waited < limitMs; waited += 100) {
    await r.clock.advance(100);
    if (r.w.runs.slice(before).some((x) => x.name === name && x.found)) {
      return r.w.runs.slice(before).find((x) => x.name === name && x.found)!.at - start;
    }
  }
  return Number.POSITIVE_INFINITY;
}

beforeEach(() => {
  LOG.length = 0;
  resetWakeBusForTests();
  delete process.env.LOOP_WAKE_MODE;
});
afterEach(() => {
  resetWakeBusForTests();
  delete process.env.LOOP_WAKE_MODE;
});

// ── Config, answer, boot line ──────────────────────────────────────────────

describe('switches and knobs', () => {
  it('each switch is exactly on or off; anything else is off and is reported by name', () => {
    expect(probeSwitch('ashby', {})).toBe('off');
    expect(probeSwitch('ashby', { ASHBY_PROBE: ' ON ' })).toBe('on');
    for (const v of ['true', '1', 'yes', 'enabled', 'onn']) expect(probeSwitch('r1', { R1_PROBE: v })).toBe('off');
    expect(probeSwitch('recording', { RECORDING_PROBE: 'on' })).toBe('on');
    expect(probeSwitch('worker_orch', { WORKER_ORCH_PROBE: 'on' })).toBe('on');
    expect(unrecognisedProbeSwitches({ ASHBY_PROBE: 'true', R1_PROBE: 'off', RECORDING_PROBE: '', WORKER_ORCH_PROBE: '1' }).sort())
      .toEqual(['ASHBY_PROBE', 'WORKER_ORCH_PROBE']);
  });

  it('WORK_PROBE_MS is 10 s, bounded 5 to 15 s; the safety net 10 min, bounded 1 to 15 min', () => {
    expect(loadWorkProbeConfig({})).toEqual({ probeMs: 10_000, safetyNetMs: 600_000 });
    expect(loadWorkProbeConfig({ WORK_PROBE_MS: '1000', WORK_PROBE_SAFETY_NET_MS: '5' })).toEqual({ probeMs: 5_000, safetyNetMs: 60_000 });
    expect(loadWorkProbeConfig({ WORK_PROBE_MS: '99999', WORK_PROBE_SAFETY_NET_MS: '99999999' })).toEqual({ probeMs: 15_000, safetyNetMs: 900_000 });
    expect(loadWorkProbeConfig({ WORK_PROBE_MS: '12s', WORK_PROBE_SAFETY_NET_MS: '-1' })).toEqual({ probeMs: 10_000, safetyNetMs: 600_000 });
    expect(WORK_PROBE_BOUNDS.probeMs).toEqual({ def: 10_000, min: 5_000, max: 15_000 });
    expect(WORK_PROBE_FAILSAFE).toEqual({
      degradeAfterErrors: 3, restoreAfterSuccesses: 5, missWindowMs: 30_000,
      overreportFirstMs: 10_000, overreportCooldownMs: 60_000, fullEveryProbes: 6,
    });
    // The cool-down grows 10, 20, 40 s and is capped so cool-down + one probe interval <= 60 s.
    expect([1, 2, 3, 4, 5].map((n) => overreportCooldownMs(n, 10_000))).toEqual([10_000, 20_000, 40_000, 50_000, 50_000]);
    expect(overreportCooldownMs(9, 15_000) + 15_000).toBeLessThanOrEqual(60_000);
  });

  it('the boot line: a second line beside S3\'s, switch names only for unrecognised values', () => {
    expect(describeWorkProbeModes({}).line).toEqual({
      error_category: 'work_probe_modes',
      // M045 S5b added the phone runtime (PHONE_PROBE) at the end.
      error_type: 'ashby_off.r1_off.recording_off.worker_orch_off.phone_off',
      schema: 'probe_ms_10000.safety_net_ms_600000',
    });
    const env = { ASHBY_PROBE: 'on', R1_PROBE: 'true', WORK_PROBE_MS: '7000' };
    expect(describeWorkProbeModes(env).line.error_type).toBe('ashby_on.r1_off.recording_off.worker_orch_off.phone_off');
    const lines: Array<[string, Record<string, unknown>]> = [];
    logSchedulerModes({
      info: (_e: string, m: Record<string, unknown>) => { lines.push(['info', m]); },
      warn: (_e: string, m: Record<string, unknown>) => { lines.push(['warn', m]); },
    } as never, env);
    expect(lines.map(([, m]) => m.error_category)).toEqual(['scheduler_modes', 'work_probe_modes', 'scheduler_mode_unrecognised']);
    expect(lines[2]![1]).toEqual({ error_category: 'scheduler_mode_unrecognised', error_type: 'R1_PROBE' });
    expect(JSON.stringify(lines)).not.toContain('true');
  });
});

describe('the answer', () => {
  const full = {
    v: 1, at: '2026-12-12T00:00:00Z',
    queues: ['ashby.signal'], queues_fresh: [], expired_job_leases: false,
    ashby_ops_due: { invite_delivery: false, scorecard_write: true, recommendation_tag: false },
    ashby_profile_due: false, ashby_progress_due: true,
    r1: { enabled: true, pending_rejects_due: false, override_check_due: false, orphans_due: true },
    recording_sweep_due: false, completed_jobs_to_reap: true,
    worker_terminal_leases: ['app-a'],
    phone: null, facts_dirty: null, impact_dirty: null,
  };

  it('reads every group asked', () => {
    const a = parseWorkProbeAnswer(full, ['queues', 'ashby', 'r1', 'recording', 'worker'])!;
    expect([...a.queues!.names]).toEqual(['ashby.signal']);
    expect(a.ashby).toEqual({ opsDue: { inviteDelivery: false, scorecardWrite: true, recommendationTag: false }, profileDue: false, progressDue: true });
    expect(a.r1).toEqual({ enabled: true, pendingRejectsDue: false, overrideCheckDue: false, orphansDue: true });
    expect(a.recording).toEqual({ sweepDue: false, completedJobsToReap: true });
    expect([...a.worker!.terminalLeases]).toEqual(['app-a']);
  });

  it('an unreadable or partial answer is null (counted as a probe error)', () => {
    expect(parseWorkProbeAnswer(null, ['queues'])).toBeNull();
    expect(parseWorkProbeAnswer('x', ['queues'])).toBeNull();
    expect(parseWorkProbeAnswer({ ...full, v: 2 }, ['queues'])).toBeNull();
    expect(parseWorkProbeAnswer({ ...full, queues: null }, ['queues'])).toBeNull();
    expect(parseWorkProbeAnswer({ ...full, queues: ['a', 3] }, ['queues'])).toBeNull();
    expect(parseWorkProbeAnswer({ ...full, ashby_ops_due: { invite_delivery: false } }, ['ashby'])).toBeNull();
    expect(parseWorkProbeAnswer({ ...full, r1: { ...full.r1, orphans_due: 'yes' } }, ['r1'])).toBeNull();
    expect(parseWorkProbeAnswer({ ...full, completed_jobs_to_reap: null }, ['recording'])).toBeNull();
    expect(parseWorkProbeAnswer({ ...full, worker_terminal_leases: null }, ['worker'])).toBeNull();
    expect(parseWorkProbeAnswer({ ...full, queues_fresh: null }, ['queues'])).toBeNull();
  });

  it('profile and progress may be null (not looked at on a probe without `full`); any other non-boolean is unreadable', () => {
    const a = parseWorkProbeAnswer({ ...full, ashby_profile_due: null, ashby_progress_due: null }, ['ashby'])!;
    expect(a.ashby!.profileDue).toBeNull();
    expect(a.ashby!.progressDue).toBeNull();
    expect(parseWorkProbeAnswer({ ...full, ashby_profile_due: 'no' }, ['ashby'])).toBeNull();
    expect(parseWorkProbeAnswer({ ...full, ashby_progress_due: 1 }, ['ashby'])).toBeNull();
  });

  it('a group not asked for is not read (it may be null)', () => {
    const a = parseWorkProbeAnswer({ v: 1, worker_terminal_leases: [], queues: null, r1: null }, ['worker']);
    expect(a).not.toBeNull();
    expect(a!.queues).toBeUndefined();
  });

  it('the request names its groups (sorted, once) and integer knobs only', () => {
    expect(probeRequestBody(['recording', 'queues', 'queues'], { reap_older_than_seconds: 604800.7, recording_grace_seconds: Number.NaN }))
      .toEqual({ p_params: { groups: ['queues', 'recording'], reap_older_than_seconds: 604800, queues: [], full: false } });
    expect(probeRequestBody(['queues'], {}, { queues: ['b', 'a', 'b'], since: '2026-12-12T00:00:00+00:00', full: true }))
      .toEqual({ p_params: { groups: ['queues'], queues: ['a', 'b'], since: '2026-12-12T00:00:00+00:00', full: true } });
  });

  it('the probe\'s jitter keeps every interval in [0.9, 1.0) of WORK_PROBE_MS', () => {
    const j = probeJitter(seeded(1));
    for (let i = 0; i < 1000; i++) {
      const factor = 0.5 + 0.5 * j();
      expect(factor).toBeGreaterThanOrEqual(0.9);
      expect(factor).toBeLessThan(1.0);
    }
  });
});

// ── Switch off: the same loops and timers ──────────────────────────────────

describe('switch off', () => {
  it('a disabled gate returns each loop object itself and registers nothing', () => {
    const clock = fakeClock();
    const loops = world([{ name: 'a', intervalMs: 5_000 }]).loops(clock);
    const gate = gateFor(['a'], clock, false);
    expect(gate.enabled).toBe(false);
    expect(gate.wrap(loops[0]!)).toBe(loops[0]);
    expect(gate.wrapAll(loops)).toBe(loops);
    expect(isProbeGatedLoop(loops[0]!)).toBe(false);
    expect(probeGateFor('ashby', { loops: ['a'], workOf: () => new Map(), source: {} }).enabled).toBe(false);
    expect(createWorkProbe({ gates: [gate, null, undefined], rpc: async () => ({ data: null, error: null }) })).toBeNull();
  });

  it('with the same jitter, the same ticks at the same instants as with no gate (one hour, with work)', async () => {
    const specs: LoopSpec[] = [{ name: 'a', intervalMs: 5_000 }, { name: 'b', intervalMs: 60_000 }, { name: 'c', intervalMs: 900_000 }];
    const run = async (noGate: boolean) => {
      // A disabled gate in the path (the switch off) against no gate code at all.
      const r = rig(specs, { gate: false, noGate, probe: false });
      for (let m = 0; m < 60; m++) {
        if (m % 7 === 0) r.w.work.set('a', 3);
        if (m % 13 === 0) r.w.work.set('b', 1);
        await r.clock.advance(60_000);
      }
      await r.scheduler.stop();
      return r.w.runs.map((x) => `${x.name}@${x.at}:${x.found}`);
    };
    const withDisabledGate = await run(false);
    const withoutGate = await run(true);
    expect(withDisabledGate).toEqual(withoutGate);
    expect(withDisabledGate.length).toBeGreaterThan(60);
  });
});

// ── Delay: after <= today ──────────────────────────────────────────────────

describe('no event is handled later than today', () => {
  // The loops under the probe and their base intervals (ms), as configured in production:
  //   Ashby signal / questions 5,000 (ASHBY_SIGNAL_POLL_MS default), operation 5,000, reclaim 60,000,
  //   profile_sweep 600,000 (pinned 60 s ceiling), ashby-progress 120,000; recording finalize 60,000,
  //   sweep 300,000, reclaim 60,000, reap 900,000; R1 assessment 5,000, status 60,000, storage 5,000;
  //   worker terminal release 15,000.
  // TODAY'S worst case from "work exists" to "the loop runs", for a loop that has been idle: its
  // delay has backed off to the ceiling, 60 s under legacy (S3: also for every loop pinned at 60 s
  // under honor), its interval under honor otherwise. AFTER: the probe's interval plus the 200 ms
  // coalescing, whatever the switches (the probe wakes through the scheduler handle).
  const INTERVALS = [5_000, 15_000, 60_000, 120_000, 300_000, 600_000, 900_000];

  for (const mode of ['legacy', 'honor'] as const) {
    for (const wakeMode of ['off', 'on'] as const) {
      it(`interval mode ${mode}, LOOP_WAKE_MODE ${wakeMode}: work the probe sees runs within 10.2 s (today: up to the ceiling)`, async () => {
        if (wakeMode === 'on') process.env.LOOP_WAKE_MODE = 'on';
        for (const intervalMs of INTERVALS) {
          const today = mode === 'legacy' ? LEGACY_IDLE_CEILING_MS : Math.max(LEGACY_IDLE_CEILING_MS, intervalMs);
          const r = rig([{ name: 'loop', intervalMs }], { mode });
          await r.clock.advance(45 * 60_000); // long idle: backed off to its ceiling
          r.w.work.set('loop', 1);
          const after = await delayUntilFound(r, 'loop');
          expect(after, `interval ${intervalMs}`).toBeLessThanOrEqual(10_000 + 200 + 100);
          expect(after).toBeLessThanOrEqual(today);
          // The control: with no probe at all (today), the same work waits for the backed-off timer.
          const ctl = rig([{ name: 'loop', intervalMs }], { mode, gate: false, probe: false });
          await ctl.clock.advance(45 * 60_000);
          ctl.w.work.set('loop', 1);
          const before = await delayUntilFound(ctl, 'loop');
          expect(before).toBeLessThanOrEqual(today + 100);
          await r.probe!.stop();
          await r.scheduler.stop();
          await ctl.scheduler.stop();
        }
      });
    }
  }

  it('an in-process event wakes a gated loop within 0.2 s, and that run is a real one (LOOP_WAKE_MODE=on)', async () => {
    process.env.LOOP_WAKE_MODE = 'on';
    const r = rig([{ name: 'loop', intervalMs: 5_000, wakeKeys: ['queue:ashby.signal'] }]);
    await r.clock.advance(30 * 60_000);
    r.w.work.set('loop', 1);
    r.w.hidden.add('loop'); // not even the probe sees it: only the event does
    const start = r.clock.now();
    expect(wake('queue:ashby.signal')).toBe(true);
    await r.clock.advance(300);
    const run = r.w.runs.find((x) => x.found);
    expect(run).toBeDefined();
    expect(run!.at - start).toBeLessThanOrEqual(200);
    expect(r.gate.mode()).toBe('probe');
    await r.probe!.stop();
    await r.scheduler.stop();
  });

  it('with LOOP_WAKE_MODE=off the bus wakes nothing, and the probe finds the same work within 10 s', async () => {
    const r = rig([{ name: 'loop', intervalMs: 5_000, wakeKeys: ['queue:ashby.signal'] }]);
    await r.clock.advance(30 * 60_000);
    r.w.work.set('loop', 1);
    expect(wake('queue:ashby.signal')).toBe(false);
    expect(await delayUntilFound(r, 'loop')).toBeLessThanOrEqual(10_300);
    await r.probe!.stop();
    await r.scheduler.stop();
  });

  it('a loop that finds work keeps running at its own cadence until it finds none (drain as today)', async () => {
    const r = rig([{ name: 'loop', intervalMs: 5_000 }]);
    await r.clock.advance(10 * 60_000);
    r.w.work.set('loop', 6);
    await r.clock.advance(60_000);
    const found = r.w.runs.filter((x) => x.found);
    expect(found).toHaveLength(6);
    for (let i = 1; i < found.length; i++) {
      // base 5 s x jitter [0.5, 1): never waits for the probe between two runs that found work
      expect(found[i]!.at - found[i - 1]!.at).toBeLessThanOrEqual(5_000);
    }
    await r.probe!.stop();
    await r.scheduler.stop();
  });
});

// ── Idle hour: requests and writes (requirement 5) ─────────────────────────

describe('one idle hour, today against the probe', () => {
  // Per runtime, its loops under the probe with their production intervals and what one idle run
  // costs, read from the code (requests per run; writes per idle run). Today (switch off) every
  // loop runs at its timer; with the switch on, only the probe's call (shared by the whole process)
  // and each loop's boot run and safety-net runs touch the database.
  const RUNTIMES: Record<string, LoopSpec[]> = {
    // signal: claim_job x4 queues; questions: x2; operation: claim_ashby_operation x3 lanes;
    // reclaim: reclaim_expired_jobs; profile_sweep: claim_ashby_profile_due; ashby-progress: the
    // scanner count read + claim_ashby_progress_due.
    ashby: [
      { name: 'signal', intervalMs: 5_000, requests: 4 },
      { name: 'questions', intervalMs: 5_000, requests: 2 },
      { name: 'operation', intervalMs: 5_000, requests: 3 },
      { name: 'reclaim', intervalMs: 60_000, requests: 1 },
      { name: 'profile_sweep', intervalMs: 600_000, idleCeilingMs: 60_000, requests: 1 },
      { name: 'ashby-progress', intervalMs: 120_000, idleCeilingMs: 60_000, requests: 2 },
    ],
    // assessment: r1_settings read + claim_job; status: r1_settings read + r1_apply_due_pending_rejects
    // (FOR UPDATE on r1_settings: a log record every run) + the orphan read; storage: claim_job x4.
    r1: [
      { name: 'r1-assessment', intervalMs: 5_000, requests: 2 },
      { name: 'r1-status', intervalMs: 60_000, requests: 3, idleWrites: 1 },
      { name: 'r1-storage', intervalMs: 5_000, requests: 4 },
    ],
    // finalize: claim_job (+ the halt read, cached); sweep: halt + two reads; reclaim; reap.
    recording: [
      { name: 'recording-finalize', intervalMs: 60_000, requests: 1 },
      { name: 'recording-sweep', intervalMs: 300_000, requests: 3 },
      { name: 'recording-reclaim', intervalMs: 60_000, requests: 1 },
      { name: 'recording-reap', intervalMs: 900_000, requests: 1 },
    ],
    // terminal release: list_terminal_session_leases x2 apps.
    worker_orch: [{ name: 'worker-orchestration-terminal-release', intervalMs: 15_000, requests: 2 }],
  };

  for (const [runtime, specs] of Object.entries(RUNTIMES)) {
    it(`${runtime}: requests an hour fall from today's to the safety nets, writes to none`, async () => {
      const today = rig(specs, { gate: false, probe: false });
      await today.clock.advance(5 * 60_000); // past every boot stagger
      const t0 = today.w.totals();
      await today.clock.advance(60 * 60_000);
      const todayHour = { requests: today.w.totals().requests - t0.requests, writes: today.w.totals().writes - t0.writes };
      await today.scheduler.stop();

      const after = rig(specs);
      await after.clock.advance(5 * 60_000);
      const a0 = after.w.totals();
      const p0 = after.probeCalls();
      await after.clock.advance(60 * 60_000);
      const afterHour = { requests: after.w.totals().requests - a0.requests, writes: after.w.totals().writes - a0.writes };
      const probeHour = after.probeCalls() - p0;
      await after.probe!.stop();
      await after.scheduler.stop();

      // Today: every loop at least once a minute (legacy ceiling).
      const perRunToday = specs.reduce((n, s) => n + (s.requests ?? 1), 0);
      expect(todayHour.requests).toBeGreaterThanOrEqual(60 * perRunToday * 0.99);
      // After: at most one safety-net run per loop per 10 minutes, nothing else (no work arrived).
      const perRunAfter = specs.reduce((n, s) => n + (s.requests ?? 1), 0);
      expect(afterHour.requests).toBeLessThanOrEqual(7 * perRunAfter);
      expect(afterHour.writes).toBeLessThanOrEqual(7 * specs.reduce((n, s) => n + (s.idleWrites ?? 0), 0));
      // The probe: about 360 calls an hour for the whole process (interval x [0.9, 1.0)).
      expect(probeHour).toBeGreaterThanOrEqual(360);
      expect(probeHour).toBeLessThanOrEqual(401);
      console.log(`[idle hour] ${runtime}: today ${todayHour.requests} requests / ${todayHour.writes} writes; `
        + `probe on ${afterHour.requests} loop requests / ${afterHour.writes} writes + ${probeHour} probe calls (shared)`);
    });
  }
});

// ── Fail-safe ──────────────────────────────────────────────────────────────

describe('fail-safe 1: probe errors', () => {
  it('3 errors in a row: degraded, ticks pass through at exactly today\'s instants; 5 successes restore', async () => {
    const specs: LoopSpec[] = [{ name: 'a', intervalMs: 5_000 }, { name: 'b', intervalMs: 60_000 }];
    const control = rig(specs, { gate: false, probe: false });
    const r = rig(specs);
    await r.clock.advance(5 * 60_000);
    await control.clock.advance(5 * 60_000);
    r.failNext(1_000);
    // 3 failures: 10 s, then 20 s, then 40 s apart (back-off), all within 2 minutes.
    await r.clock.advance(2 * 60_000);
    await control.clock.advance(2 * 60_000);
    expect(r.gate.mode()).toBe('degraded');
    expect(LOG.filter(([, m]) => m.error_category === 'work_probe_degraded')).toHaveLength(1);
    const from = r.clock.now();
    await r.clock.advance(20 * 60_000);
    await control.clock.advance(20 * 60_000);
    const seen = (runs: typeof r.w.runs) => runs.filter((x) => x.at >= from).map((x) => `${x.name}@${x.at}`);
    expect(seen(r.w.runs)).toEqual(seen(control.w.runs));
    expect(seen(r.w.runs).length).toBeGreaterThan(20);
    // Back: 5 successes in a row.
    r.failNext(0);
    await r.clock.advance(5 * 60_000);
    expect(r.gate.mode()).toBe('probe');
    expect(LOG.filter(([, m]) => m.error_category === 'work_probe_restored')).toHaveLength(1);
    expect(r.probe!.snapshot().degraded).toBe(false);
    await r.probe!.stop();
    await r.scheduler.stop();
    await control.scheduler.stop();
  });

  it('two errors then a success is not degraded', async () => {
    const r = rig([{ name: 'a', intervalMs: 5_000 }]);
    await r.clock.advance(60_000);
    r.failNext(2);
    await r.clock.advance(2 * 60_000);
    expect(r.gate.mode()).toBe('probe');
    expect(LOG.some(([, m]) => m.error_category === 'work_probe_degraded')).toBe(false);
    await r.probe!.stop();
    await r.scheduler.stop();
  });

  it('a probe that never answers (never started): ticks pass through after 30 s, at today\'s instants', async () => {
    const specs: LoopSpec[] = [{ name: 'a', intervalMs: 5_000 }];
    const control = rig(specs, { gate: false, probe: false });
    const r = rig(specs, { probe: false });
    await r.clock.advance(40_000);
    await control.clock.advance(40_000);
    const from = r.clock.now();
    await r.clock.advance(10 * 60_000);
    await control.clock.advance(10 * 60_000);
    const seen = (runs: typeof r.w.runs) => runs.filter((x) => x.at >= from).map((x) => x.at);
    expect(seen(r.w.runs)).toEqual(seen(control.w.runs));
    await r.scheduler.stop();
    await control.scheduler.stop();
  });
});

describe('fail-safe 2: a probe miss (two safety runs in a row that find work the probe denied)', () => {
  it('drift: work_probe_miss with the loop name, the runtime on today\'s cadence for good, and no further probe call', async () => {
    const specs: LoopSpec[] = [{ name: 'a', intervalMs: 5_000 }, { name: 'b', intervalMs: 5_000 }];
    const r = rig(specs);
    await r.clock.advance(60_000);
    r.w.hidden.add('a'); // the probe's copy never sees this kind of work: drift
    const start = r.clock.now();
    let first = Number.NaN;
    for (let s = 0; s < 13 * 60 && r.gate.mode() !== 'miss'; s += 10) {
      if (s % 30 === 0) r.w.work.set('a', (r.w.work.get('a') ?? 0) + 1); // keeps arriving
      await r.clock.advance(10_000);
      if (Number.isNaN(first)) {
        const found = r.w.runs.find((x) => x.name === 'a' && x.found && x.at >= start);
        if (found) first = found.at - start;
      }
    }
    // The first such work waited for the safety net (10 min after the last run); from then on the
    // loop was suspect and ran at today's cadence until the second find made it a miss.
    expect(first).toBeLessThanOrEqual(600_000 + 60_000 + 10_200);
    expect(r.gate.mode()).toBe('miss');
    expect(LOG.filter(([, m]) => m.error_category === 'work_probe_miss_suspect')).toHaveLength(1);
    expect(LOG.filter(([, m]) => m.error_category === 'work_probe_miss')).toEqual([
      ['warn', { error_category: 'work_probe_miss', error_type: 'a', phase: 'worker_orch' }],
    ]);
    // For good: every timer tick runs the loop (none skipped), at least once a minute under legacy.
    const skipped = () => r.gate.snapshot().loops.reduce((n, l) => n + l.skippedTicks, 0);
    const skippedAtMiss = skipped();
    const from = r.clock.now();
    await r.clock.advance(20_000);
    const calls = r.probeCalls();
    await r.clock.advance(30 * 60_000);
    expect(r.gate.mode()).toBe('miss');
    expect(skipped()).toBe(skippedAtMiss);
    for (const name of ['a', 'b']) {
      const at = r.w.runs.filter((x) => x.name === name && x.at >= from).map((x) => x.at);
      expect(at.length).toBeGreaterThanOrEqual(30);
      for (let i = 1; i < at.length; i++) expect(at[i]! - at[i - 1]!).toBeLessThanOrEqual(LEGACY_IDLE_CEILING_MS);
    }
    // S2: a runtime in miss is not probed; with no gate left the probe stops itself.
    expect(r.probeCalls()).toBe(calls);
    expect(r.probe!.snapshot().idle).toBe(true);
    expect(r.probe!.scheduler.running()).toBe(false);
    r.gate.setDegraded(false);
    expect(r.gate.mode()).toBe('miss');
    await r.probe!.stop();
    await r.scheduler.stop();
  });

  it('work that arrives between the probe\'s read and the safety run is one suspect, never a miss', async () => {
    const r = rig([{ name: 'a', intervalMs: 5_000 }]);
    await r.clock.advance(60_000);
    // Arrives, unseen by the probe, just before the safety run (a race, not drift), once.
    r.w.hidden.add('a');
    await r.clock.advance(9 * 60_000 + 50_000);
    r.w.work.set('a', 1);
    await r.clock.advance(30 * 60_000);
    expect(r.w.work.get('a')).toBe(0);
    expect(r.gate.mode()).toBe('probe');
    expect(LOG.filter(([, m]) => m.error_category === 'work_probe_miss_suspect')).toHaveLength(1);
    expect(LOG.some(([, m]) => m.error_category === 'work_probe_miss')).toBe(false);
    // The suspect cleared at the next safety run that found nothing.
    expect(r.gate.snapshot().loops[0]!.suspect).toBe(false);
    expect(r.gate.snapshot().suspects).toBe(1);
    await r.probe!.stop();
    await r.scheduler.stop();
  });

  it('no miss when the probe sees the work: hours of arrivals, the mode never leaves probe', async () => {
    const r = rig([{ name: 'a', intervalMs: 5_000 }, { name: 'b', intervalMs: 60_000 }]);
    for (let m = 0; m < 6 * 60; m++) {
      if (m % 17 === 3) r.w.work.set('a', (r.w.work.get('a') ?? 0) + 2);
      if (m % 41 === 5) r.w.work.set('b', (r.w.work.get('b') ?? 0) + 1);
      await r.clock.advance(60_000);
    }
    expect(r.gate.mode()).toBe('probe');
    expect(r.w.work.get('a')).toBe(0);
    expect(r.w.work.get('b')).toBe(0);
    expect(LOG.some(([, m]) => m.error_category === 'work_probe_miss' || m.error_category === 'work_probe_miss_suspect')).toBe(false);
    await r.probe!.stop();
    await r.scheduler.stop();
  });
});

describe('fail-safe: one failed or slow probe', () => {
  it('ONE failed probe: every gate passes through at once (no 3-error wait), and gates again after the next good answer', async () => {
    const clock = fakeClock();
    let calls = 0;
    const gate = gateFor(['a'], clock);
    const [g] = gate.wrapAll([{ name: 'a', intervalMs: 5_000, tick: async () => { calls += 1; return false; } }]);
    gate.bind({ wake: () => true });
    let fail = false;
    const probe = createWorkProbe({
      gates: [gate],
      rpc: async () => (fail ? { data: null, error: { message: 'x' } } : { data: { v: 1, worker_terminal_leases: [] }, error: null }),
      config: { probeMs: 10_000, safetyNetMs: 600_000 },
      scheduler: { setTimer: clock.setTimer, clearTimer: clock.clearTimer, now: clock.now, random: seeded(5) },
    })!;
    expect(await probe.probeOnce()).toBe(true);
    await g!.tick(); // boot
    await g!.tick(); // gated: nothing reported, skipped
    expect(calls).toBe(1);
    fail = true;
    expect(await probe.probeOnce()).toBe(false);
    expect(gate.snapshot().failing).toBe(true);
    expect(gate.mode()).toBe('probe'); // one error is not "degraded"
    await g!.tick();
    await g!.tick();
    expect(calls).toBe(3); // every tick runs, as with the switch off
    fail = false;
    expect(await probe.probeOnce()).toBe(true);
    expect(gate.snapshot().failing).toBe(false);
    await g!.tick();
    expect(calls).toBe(3); // gated again
    await probe.stop();
  });

  it('an answer slower than one probe interval is dropped as a failure; an answer is stamped with its start', async () => {
    const clock = fakeClock();
    const gate = gateFor(['a'], clock);
    gate.wrap({ name: 'a', intervalMs: 5_000, tick: async () => false });
    let delay = 11_000;
    const probe = createWorkProbe({
      gates: [gate],
      rpc: () => new Promise((resolve) => {
        clock.setTimer(() => resolve({ data: { v: 1, at: '2026-12-12T00:00:00+00:00', worker_terminal_leases: [] }, error: null }), delay);
      }),
      config: { probeMs: 10_000, safetyNetMs: 600_000 },
      scheduler: { setTimer: clock.setTimer, clearTimer: clock.clearTimer, now: clock.now, random: seeded(5) },
    })!;
    let done = probe.probeOnce();
    await clock.advance(11_000);
    expect(await done).toBe(false);
    expect(gate.snapshot().failing).toBe(true);
    delay = 2_000;
    const startedAt = clock.now();
    done = probe.probeOnce();
    await clock.advance(2_000);
    expect(await done).toBe(true);
    expect(gate.snapshot().failing).toBe(false);
    // The answer's age is counted from the request's start, not its return.
    expect(gate.snapshot().lastAnswerAgeMs).toBe(clock.now() - startedAt);
    await probe.stop();
  });

  it('a runtime map that throws: that runtime passes through until it reads an answer again', async () => {
    const clock = fakeClock();
    let throwNow = true;
    const gate = createProbeGate({
      runtime: 'worker_orch', enabled: true, loops: ['a'],
      workOf: () => { if (throwNow) throw new Error('map'); return new Map(); },
      safetyNetMs: 600_000, probeMs: 10_000, now: clock.now, log,
    });
    let calls = 0;
    const [g] = gate.wrapAll([{ name: 'a', intervalMs: 5_000, tick: async () => { calls += 1; return false; } }]);
    gate.bind({ wake: () => true });
    gate.onAnswer({}, clock.now());
    await g!.tick();
    await g!.tick();
    expect(calls).toBe(2); // passed through
    throwNow = false;
    gate.onAnswer({}, clock.now());
    await g!.tick();
    expect(calls).toBe(2); // gated again (booted, nothing reported)
  });
});

describe('the safety net is a floor; writers keep to the beat', () => {
  it('a key that never reports (stuck): the loop still runs within the safety net + 30 s + one timer ceiling', async () => {
    const clock = fakeClock();
    const runs: number[] = [];
    const gate = createProbeGate({
      runtime: 'worker_orch', enabled: true, loops: ['a'],
      workOf: () => new Map([['a', false]]), // "work that waits", forever: never a no, never a wake
      safetyNetMs: 600_000, probeMs: 10_000, now: clock.now, log,
    });
    const scheduler = createLoopScheduler({
      loops: gate.wrapAll([{ name: 'a', intervalMs: 5_000, tick: async () => { runs.push(clock.now()); return false; } }]),
      setTimer: clock.setTimer, clearTimer: clock.clearTimer, now: clock.now, random: seeded(3),
    });
    gate.bind(scheduler);
    const probe = createWorkProbe({
      gates: [gate], rpc: async () => ({ data: { v: 1, worker_terminal_leases: [] }, error: null }),
      config: { probeMs: 10_000, safetyNetMs: 600_000 },
      scheduler: { setTimer: clock.setTimer, clearTimer: clock.clearTimer, now: clock.now, random: seeded(5) },
    })!;
    scheduler.start();
    probe.start();
    await clock.advance(60 * 60_000);
    expect(runs.length).toBeGreaterThanOrEqual(6);
    for (let i = 1; i < runs.length; i++) expect(runs[i]! - runs[i - 1]!).toBeLessThanOrEqual(600_000 + 30_000 + LEGACY_IDLE_CEILING_MS);
    await probe.stop();
    await scheduler.stop();
  });

  it('a beat loop\'s safety runs happen only in the 2 minutes after a quarter hour', async () => {
    const clock = fakeClock();
    const runs: number[] = [];
    const gate = createProbeGate({
      runtime: 'worker_orch', enabled: true, loops: ['a'], beatLoops: ['a'],
      workOf: () => new Map([['a', null]]),
      safetyNetMs: 600_000, probeMs: 10_000, now: clock.now, log,
    });
    const scheduler = createLoopScheduler({
      loops: gate.wrapAll([{ name: 'a', intervalMs: 60_000, tick: async () => { runs.push(clock.now()); return false; } }]),
      setTimer: clock.setTimer, clearTimer: clock.clearTimer, now: clock.now, random: seeded(3),
    });
    gate.bind(scheduler);
    const probe = createWorkProbe({
      gates: [gate], rpc: async () => ({ data: { v: 1, worker_terminal_leases: [] }, error: null }),
      config: { probeMs: 10_000, safetyNetMs: 600_000 },
      scheduler: { setTimer: clock.setTimer, clearTimer: clock.clearTimer, now: clock.now, random: seeded(5) },
    })!;
    scheduler.start();
    probe.start();
    await clock.advance(2 * 60 * 60_000);
    const after = runs.slice(1); // the boot run is not a safety run
    expect(after.length).toBeGreaterThanOrEqual(6);
    for (const t of after) expect(inBeatWindow(t)).toBe(true);
    await probe.stop();
    await scheduler.stop();
  });
});

describe('over-report and a busy runner', () => {
  function overreportRig(opts: { sig: () => string | null; fresh?: () => boolean; busy?: () => boolean; tick: () => Promise<boolean> }) {
    const clock = fakeClock();
    const gate = createProbeGate({
      runtime: 'worker_orch', enabled: true, loops: ['a'],
      workOf: () => {
        const sig = opts.sig();
        return new Map([['a', sig === null ? null : { sig, fresh: opts.fresh?.() === true }]]);
      },
      ...(opts.busy ? { busyOf: () => opts.busy!() } : {}),
      safetyNetMs: 600_000, probeMs: 10_000, now: clock.now, log,
    });
    const scheduler = createLoopScheduler({
      loops: gate.wrapAll([{ name: 'a', intervalMs: 5_000, tick: opts.tick }]),
      setTimer: clock.setTimer, clearTimer: clock.clearTimer, now: clock.now, random: seeded(3),
    });
    gate.bind(scheduler);
    const probe = createWorkProbe({
      gates: [gate], rpc: async () => ({ data: { v: 1, worker_terminal_leases: [] }, error: null }),
      config: { probeMs: 10_000, safetyNetMs: 600_000 }, log,
      scheduler: { setTimer: clock.setTimer, clearTimer: clock.clearTimer, now: clock.now, random: seeded(5) },
    })!;
    scheduler.start();
    probe.start();
    return { clock, gate, scheduler, probe };
  }

  it('work the loop cannot take (a held scanner): the cool-down grows 10, 20, 40 s and every gap stays within today\'s 60 s', async () => {
    const runs: number[] = [];
    let now = (): number => 0;
    const r = overreportRig({ sig: () => 'q1', tick: async () => { runs.push(now()); return false; } });
    now = r.clock.now;
    await r.clock.advance(60_000);
    const before = runs.length;
    await r.clock.advance(10 * 60_000);
    const window = runs.slice(before);
    expect(window.length).toBeGreaterThanOrEqual(10);
    for (let i = 1; i < window.length; i++) {
      expect(window[i]! - window[i - 1]!).toBeGreaterThanOrEqual(10_000);
      expect(window[i]! - window[i - 1]!).toBeLessThanOrEqual(60_000 + 300);
    }
    expect(LOG.filter(([, m]) => m.error_category === 'work_probe_overreport')).toEqual([
      ['info', { error_category: 'work_probe_overreport', error_type: 'a', phase: 'worker_orch' }],
    ]);
    await r.probe.stop();
    await r.scheduler.stop();
  });

  it('new work in a queue already reported (fresh) wakes it at once during a cool-down', async () => {
    const runs: number[] = [];
    let fresh = false;
    let now = (): number => 0;
    const r = overreportRig({ sig: () => 'q1', fresh: () => fresh, tick: async () => { runs.push(now()); return false; } });
    now = r.clock.now;
    await r.clock.advance(4 * 60_000); // deep in cool-down (50 s)
    const last = runs[runs.length - 1]!;
    await r.clock.advance(Math.max(0, last + 5_000 - r.clock.now()));
    const n = runs.length;
    fresh = true;
    const t = r.clock.now();
    await r.clock.advance(10_500);
    expect(runs.length).toBe(n + 1);
    expect(runs[n]! - t).toBeLessThanOrEqual(10_200);
    await r.probe.stop();
    await r.scheduler.stop();
  });

  it('a full runner (both slots busy during an import) never cools down: every freed slot is claimed no later than without the gate', async () => {
    const run = async (gated: boolean): Promise<number[]> => {
      let inFlight = 0;
      let backlog = 12;
      const claims: number[] = [];
      let clockRef: ReturnType<typeof fakeClock> | null = null;
      const tick = async (): Promise<boolean> => {
        let took = 0;
        while (inFlight < 2 && backlog > 0) {
          inFlight += 1;
          backlog -= 1;
          took += 1;
          claims.push(clockRef!.now());
          clockRef!.setTimer(() => { inFlight -= 1; }, 20_000);
        }
        return took > 0;
      };
      if (gated) {
        const r = overreportRig({ sig: () => (backlog > 0 ? 'ashby.ingestion' : null), busy: () => inFlight > 0, tick });
        clockRef = r.clock;
        await r.clock.advance(6 * 60_000);
        await r.probe.stop();
        await r.scheduler.stop();
      } else {
        const clock = fakeClock();
        clockRef = clock;
        const scheduler = createLoopScheduler({
          loops: [{ name: 'a', intervalMs: 5_000, tick }],
          setTimer: clock.setTimer, clearTimer: clock.clearTimer, now: clock.now, random: seeded(3),
        });
        scheduler.start();
        await clock.advance(6 * 60_000);
        await scheduler.stop();
      }
      expect(backlog).toBe(0);
      return claims;
    };
    const today = await run(false);
    const gated = await run(true);
    expect(gated).toHaveLength(today.length);
    for (let i = 0; i < today.length; i++) expect(gated[i]!).toBeLessThanOrEqual(today[i]!);
    expect(LOG.some(([, m]) => m.error_category === 'work_probe_overreport')).toBe(false);
  });
});

// ── Stop ───────────────────────────────────────────────────────────────────

describe('stop', () => {
  it('no wake once stop begins: an answer still in flight is dropped; nothing stays armed', async () => {
    const clock = fakeClock();
    let woke = 0;
    const gate = gateFor(['a'], clock);
    gate.wrap({ name: 'a', intervalMs: 5_000, tick: async () => false });
    gate.bind({ wake: () => { woke += 1; return true; } });
    let release: (v: { data: unknown; error: unknown }) => void = () => {};
    const probe = createWorkProbe({
      gates: [gate],
      rpc: () => new Promise((resolve) => { release = resolve; }),
      config: { probeMs: 10_000, safetyNetMs: 600_000 },
      scheduler: { setTimer: clock.setTimer, clearTimer: clock.clearTimer, now: clock.now, random: seeded(5) },
    })!;
    // First answer, normally: the loop has not booted, so nothing is woken yet.
    const once = probe.probeOnce();
    release({ data: { v: 1, worker_terminal_leases: ['a'] }, error: null });
    expect(await once).toBe(true);
    // An answer in flight when stop begins.
    const inflight = probe.probeOnce();
    const stopping = probe.stop();
    release({ data: { v: 1, worker_terminal_leases: ['a'] }, error: null });
    expect(await inflight).toBe(false);
    await stopping;
    expect(woke).toBe(0);
    gate.onAnswer({ worker: { terminalLeases: new Set(['a']) } }, clock.now());
    expect(woke).toBe(0);
    expect(probe.scheduler.running()).toBe(false);
    expect(clock.pendingCount()).toBe(0);
  });

  it('a started probe stops with its loop: no timer left, and starting again after stop does nothing', async () => {
    const r = rig([{ name: 'a', intervalMs: 5_000 }]);
    await r.clock.advance(60_000);
    await r.probe!.stop();
    await r.scheduler.stop();
    expect(r.clock.pendingCount()).toBe(0);
    r.probe!.start();
    expect(r.probe!.scheduler.running()).toBe(false);
  });
});

// ── The gate's bookkeeping ─────────────────────────────────────────────────

describe('the gate', () => {
  it('governs only its loops: another loop passes through unchanged', () => {
    const clock = fakeClock();
    const gate = gateFor(['a'], clock);
    const a: SchedulerLoopConfig = { name: 'a', intervalMs: 5_000, tick: async () => false };
    const reconcile: SchedulerLoopConfig = { name: 'reconcile', intervalMs: 900_000, tick: async () => false };
    const [ga, gr] = gate.wrapAll([a, reconcile]);
    expect(isProbeGatedLoop(ga!)).toBe(true);
    expect(gr).toBe(reconcile);
    expect(ga!.intervalMs).toBe(5_000);
  });

  it('a failed run is retried at the loop\'s next timer tick, as today', async () => {
    const clock = fakeClock();
    let calls = 0;
    let fail = true;
    const gate = gateFor(['a'], clock);
    const [g] = gate.wrapAll([{ name: 'a', intervalMs: 5_000, tick: async () => { calls += 1; if (fail) throw new Error('db'); return false; } }]);
    gate.bind({ wake: () => true });
    gate.onAnswer({ worker: { terminalLeases: new Set() } }, clock.now());
    await expect(g!.tick()).rejects.toThrow('db'); // boot run fails
    fail = false;
    expect(await g!.tick()).toBe(false); // retried
    expect(await g!.tick()).toBe(false); // then idle: skipped
    expect(calls).toBe(2);
  });
});
