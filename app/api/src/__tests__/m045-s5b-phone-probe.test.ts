/**
 * M045 S5b: the phone runtime under the work probe (PHONE_PROBE, design 1C/1D).
 *
 * Everything runs on fake timers against a REAL phone runtime and a REAL work-probe runner, with
 * injected fakes for the database reads and writes. Nothing reaches a database, a provider or a
 * carrier. What is proved:
 *
 *   A. switch off (the default): no gate, the very same loops, no release call, the diagnostics
 *      re-read kept: today's runtime;
 *   B. the reading of the phone answer: strict parsing, and which key wakes which loop (the IST
 *      window, the halt and the test gate as the due pass decides them);
 *   C. the bounds: a backlog is dialled at EXACTLY the instants it is dialled with the switch off;
 *      a row that becomes due is picked up within one probe interval plus the wake (<= 10.2 s,
 *      today's worst case is the 15 s due interval); an expired attempt lease is reclaimed within
 *      the same; nothing runs outside the IST window, and the pass runs within one interval of the
 *      window opening; the halt is still read by the pass itself;
 *   D. silence: idle, no loop makes a request after its boot run, and no sweep claims its lease;
 *      a sweep claims only when its key is true (probe-then-claim); the leases held are released
 *      on stop;
 *   E. every fail-safe of the S4 gate (degraded, silent, miss) puts the phone runtime back on
 *      today's cadence, and the probe's return restores it;
 *   F. the diagnostics re-read: one gate read per pass with the switch on, two with it off.
 */

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createPhoneRuntime, type PhoneRuntimeHandle } from '../lib/phone-runtime/runtime.js';
import { createPhoneProbe, PHONE_LOOP_IDLE_ANSWER } from '../lib/phone-runtime/probe.js';
import { PHONE_ASSESSMENT_QUEUE, PHONE_DIAL_QUEUE, type PhoneRuntimeConfig } from '../lib/phone-runtime/config.js';
import { loadPhoneScreeningConfig, type PhoneScreeningConfig, type PhoneStores } from '../lib/phone-screening/index.js';
import type { DuePhoneEngagement, PhoneRuntimeReader } from '../lib/phone-runtime/read.js';
import { wrapDialableNumber } from '../integrations/livekit-phone-dial/dialable-number.js';
import type { Queue } from '../lib/queue/index.js';
import {
  clearPhoneRuntimeRegistration,
  phoneRuntimeDegradeReasons,
  phoneRuntimeView,
  registerPhoneRuntime,
} from '../lib/phone-runtime/health.js';
import {
  PHONE_PROBE_LOOPS,
  PHONE_PROBE_SWEEPS,
  createWorkProbe,
  parsePhoneProbeAnswer,
  parseWorkProbeAnswer,
  phoneProbeWork,
  probeGateFor,
  probeRequestBody,
  RUNTIME_GROUPS,
  type WorkProbeAnswer,
  type WorkProbeHandle,
} from '../lib/work-probe/index.js';

// ── Fixtures ───────────────────────────────────────────────────────────────

const DIALABLE = ['+9', '1', '70', '1234', '5678'].join('');
const ON = { PHONE_PROBE: 'on' } as NodeJS.ProcessEnv;
const OFF = {} as NodeJS.ProcessEnv;

function screeningConfig(): PhoneScreeningConfig {
  return { ...loadPhoneScreeningConfig({} as NodeJS.ProcessEnv), screeningEnabled: true, runtimeEnabled: true, dialMode: 'synthetic' };
}

/** Today's shipped cadences (15 s due, 30 s reclaim, 60 s reconcile, 120 s expire). */
function shippedCadences(): PhoneRuntimeConfig {
  return {
    dueMs: 15_000, reclaimMs: 30_000, reconcileMs: 60_000, expireMs: 120_000,
    dueLimit: 3, reclaimLimit: 25, jobLeaseSeconds: 60, partialFinalizeGraceSec: 180,
  };
}

interface Calls {
  due: number[];
  gateReads: number[];
  backlog: number;
  reclaims: number[];
  expires: number;
  claims: Array<{ sweep: string; at: number }>;
  sweeps: Record<string, number>;
  queueClaims: number;
  rpc: Array<{ fn: string; args: unknown }>;
}

function calls(): Calls {
  return { due: [], gateReads: [], backlog: 0, reclaims: [], expires: 0, claims: [], sweeps: {}, queueClaims: 0, rpc: [] };
}

function dueRow(n: number): DuePhoneEngagement {
  return {
    engagementId: `ENG-${n}`, state: 'eligible', candidateId: `CAND-${n}`, roleId: null,
    sessionId: `SESS-${n}`, nextEligibleAt: null, noAnswerAttempts: 0, updatedAt: null,
  };
}

interface World {
  /** Rows the legacy due read returns. */
  due: DuePhoneEngagement[];
  /** The halt switch as `phone_backlog` reports it. */
  halted: boolean;
  /** Rows each sweep reports changed (0: an idle sweep). */
  sweepWork: Record<string, number>;
  reclaimable: number;
  /** When true, every other reclaim finds a lease (a predicate that has drifted from the probe's). */
  reclaimAlternate: boolean;
  /** How long the due read takes (ms of fake time). */
  dueReadMs: number;
  /** Sweep runs that still answer a non-ok status, per sweep. */
  sweepFailures: Record<string, number>;
  gate: boolean;
}

function world(): World {
  return { due: [], halted: false, sweepWork: {}, reclaimable: 0, reclaimAlternate: false, dueReadMs: 0, sweepFailures: {}, gate: false };
}

function makeReader(w: World, c: Calls): PhoneRuntimeReader {
  return {
    async activeTestGate() {
      c.gateReads.push(Date.now());
      return w.gate ? { id: 'GATE', candidateId: 'CAND-1', engagementId: 'ENG-1', expiresAt: '2099-01-01T00:00:00.000Z' } : null;
    },
    // The dial gap's clock (read only with a gap): somebody was called just now.
    async lastDialStart() { return new Date().toISOString(); },
    async listDueEngagements() {
      c.due.push(Date.now());
      const rows = w.due;
      if (w.dueReadMs > 0) await new Promise((r) => setTimeout(r, w.dueReadMs));
      return rows;
    },
    async listDialableNumbers(input) {
      return new Map(input.candidateIds.map((id) => [id, wrapDialableNumber(DIALABLE)] as const));
    },
    async findSessionForEngagement() { return null; },
    async findReusableSession() { return null; },
    async countLiveEngagements() { return 1; },
    async engagementOwningSession() { return null; },
    async readSessionForReuse() { return { status: 'waiting', roomVerified: true }; },
    consent: {
      async latestConsentRecord() { return { status: 'granted', consents: [], expiresAt: null }; },
      async activeConsentTemplate() { return { requiredConsents: [] }; },
    },
  } as PhoneRuntimeReader;
}

function makeStores(w: World, c: Calls): PhoneStores {
  const sweep = (name: string, key: string) => async () => {
    c.sweeps[name] = (c.sweeps[name] ?? 0) + 1;
    if ((w.sweepFailures[name] ?? 0) > 0) {
      w.sweepFailures[name] = (w.sweepFailures[name] ?? 1) - 1;
      return { status: 'unknown' as const };
    }
    const n = w.sweepWork[name] ?? 0;
    return { status: 'ok' as const, examined: n, skipped: 0, [key]: n, sessions: [] };
  };
  return {
    async backlog() {
      c.backlog += 1;
      return { status: 'ok', admission: { controlPresent: true, halted: w.halted, haltReason: w.halted ? 'operator_pause' : null } };
    },
    async reclaimAttemptLeases() {
      c.reclaims.push(Date.now());
      if (w.reclaimAlternate) return { status: 'ok', reclaimed: c.reclaims.length % 2 === 0 ? 1 : 0 };
      const n = w.reclaimable;
      w.reclaimable = 0;
      return { status: 'ok', reclaimed: n };
    },
    async expireAppointments() { c.expires += 1; return { status: 'ok', expired: 0, held: 0, released: 0 }; },
    async claimSweep(input: { sweep: string }) { c.claims.push({ sweep: input.sweep, at: Date.now() }); return { status: 'ok' as const }; },
    sweepDayRolled: sweep('dayroll', 'rolled'),
    sweepSameDayRetry: sweep('sameday', 'released'),
    sweepOrphanSessions: sweep('orphansess', 'expired'),
    sweepStrandedSessions: sweep('stranded', 'completed'),
    sweepStrandedRecordings: sweep('recstrand', 'finalized'),
    finalizePartialSessions: sweep('partialfin', 'finalized'),
  } as unknown as PhoneStores;
}

function makeQueue(c: Calls): Queue {
  return {
    async claim() { c.queueClaims += 1; return null; },
    async completeClaim() { return true; },
    async failClaim() { return 'failed'; },
    async heartbeat() { return true; },
    async deferClaim() { return 'deferred'; },
  } as unknown as Queue;
}

const live: Array<{ stop(): Promise<void> }> = [];

function build(opts: { w: World; c: Calls; source: NodeJS.ProcessEnv; cadences?: PhoneRuntimeConfig; gateMode?: boolean; gap?: number }): PhoneRuntimeHandle {
  const client = {
    rpc: async (fn: string, args: unknown) => {
      opts.c.rpc.push({ fn, args });
      return { data: { status: 'ok', released: true }, error: null };
    },
  };
  const rt = createPhoneRuntime({
    config: screeningConfig(),
    runtimeConfig: opts.cadences ?? shippedCadences(),
    client: client as never,
    queue: makeQueue(opts.c),
    stores: makeStores(opts.w, opts.c),
    reader: makeReader(opts.w, opts.c),
    owner: 'phone-test-owner',
    scheduler: { random: () => 0.5 },
    probeSource: opts.source,
    ...(opts.gap === undefined ? {} : { dialMinGapSec: opts.gap }),
    ...(opts.gateMode
      ? {
        dueModes: { gate: 'gate' as const, read: 'legacy' as const },
        dueReader: {
          async dueGate() {
            opts.c.gateReads.push(Date.now());
            return { controlPresent: true, halted: opts.w.halted, haltReason: null, testGate: null };
          },
          async listDialableDue() { return []; },
          async stuckSessions() { return 0; },
        },
      }
      : {}),
  });
  expect(rt).not.toBeNull();
  live.push(rt!);
  return rt!;
}

/** The phone part of a probe answer: everything idle unless overridden. */
interface PhoneAnswerOverrides {
  control_present?: boolean; halted?: boolean; halt_reason?: string | null; test_gate?: boolean;
  due_exists?: boolean; expired_attempt_leases?: boolean; appointments_overdue?: boolean;
  sweeps?: Partial<Record<(typeof PHONE_PROBE_SWEEPS)[number], boolean>>; live_attempts?: boolean;
  /** An ordinary (not `full`) probe: the five long-grace sweep keys answer null. */
  notFull?: boolean;
}

function rawAnswer(p: PhoneAnswerOverrides = {}, queues: string[] = []): Record<string, unknown> {
  // Without `full` the five long-grace sweeps are not looked at (null); partialfin always is.
  const sweeps = Object.fromEntries(PHONE_PROBE_SWEEPS.map((s) => [s,
    p.notFull && s !== 'partialfin' ? null : p.sweeps?.[s] ?? false]));
  return {
    v: 1, queues, queues_fresh: [], expired_job_leases: false,
    phone: {
      control_present: p.control_present ?? true, halted: p.halted ?? false, halt_reason: p.halt_reason ?? null,
      test_gate: p.test_gate ?? false, due_exists: p.due_exists ?? false,
      expired_attempt_leases: p.expired_attempt_leases ?? false, appointments_overdue: p.appointments_overdue ?? false,
      sweeps, live_attempts: p.live_attempts ?? false,
    },
  };
}

/** A real work-probe runner whose answer the test controls (and can make fail). */
function probeOf(rt: PhoneRuntimeHandle, answer: () => Record<string, unknown> | 'error'): { handle: WorkProbeHandle; asked: unknown[] } {
  const asked: unknown[] = [];
  const handle = createWorkProbe({
    gates: [rt.probeGate],
    rpc: async (body) => {
      asked.push(body);
      const a = answer();
      return a === 'error' ? { data: null, error: { message: 'boom' } } : { data: a, error: null };
    },
    config: { probeMs: 10_000, safetyNetMs: 600_000 },
    scheduler: { random: () => 0.5 },
  })!;
  expect(handle).not.toBeNull();
  live.unshift(handle); // stopped before the runtime, as index.ts does
  return { handle, asked };
}

function ticks(rt: PhoneRuntimeHandle, loop: string): number {
  return rt.scheduler.health().loops.find((l) => l.name === loop)!.ticks;
}

beforeEach(() => {
  vi.useFakeTimers();
  // 11:30 IST: inside the calling window.
  vi.setSystemTime(new Date('2026-08-24T06:00:00.000Z'));
});

afterEach(async () => {
  clearPhoneRuntimeRegistration();
  while (live.length > 0) await live.shift()!.stop();
  vi.useRealTimers();
});

// ═══════════════════════════════════════════════════════════════════════════
// A. Switch off: today's runtime
// ═══════════════════════════════════════════════════════════════════════════

describe('A. PHONE_PROBE off (the default): today\'s runtime', () => {
  it('no gate; the probe wrapper hands back the very same loops; a value other than exactly on is off', () => {
    const c = calls();
    expect(build({ w: world(), c, source: OFF }).probeGate).toBeNull();
    expect(build({ w: world(), c, source: { PHONE_PROBE: 'true' } as NodeJS.ProcessEnv }).probeGate).toBeNull();
    expect(build({ w: world(), c, source: { PHONE_PROBE: '1' } as NodeJS.ProcessEnv }).probeGate).toBeNull();
    expect(build({ w: world(), c, source: { PHONE_PROBE: ' ON ' } as NodeJS.ProcessEnv }).probeGate).not.toBeNull();
    const loops = [{ name: 'phone-due', intervalMs: 1, tick: async () => true }];
    const off = createPhoneProbe({
      source: OFF, client: {}, owner: 'o', queues: [], windowOpen: () => true, reconcileActive: () => true,
      params: () => { throw new Error('read_when_off'); },
    });
    expect(off.wrap(loops)).toBe(loops);
    expect(off.wrap(loops)[0]).toBe(loops[0]);
    expect(off.gate).toBeNull();
    expect(off.enabled).toBe(false);
  });

  it('switch off: the loops tick and request exactly as today, and stop() makes no release call', async () => {
    const c = calls();
    const rt = build({ w: world(), c, source: OFF });
    rt.scheduler.start();
    await vi.advanceTimersByTimeAsync(600_000);
    // The due pass runs every 11.25 s (15 s x 0.75 at this jitter) and every sweep claims on every
    // tick (every 45 s: 120 s capped at the 60 s ceiling, x 0.75).
    expect(c.due.length).toBeGreaterThanOrEqual(50);
    expect(c.claims.filter((x) => x.sweep === 'dayroll').length).toBeGreaterThanOrEqual(12);
    await rt.stop();
    live.splice(live.indexOf(rt), 1);
    expect(c.rpc.filter((r) => r.fn === 'release_phone_sweep')).toEqual([]);
  });
});

// ═══════════════════════════════════════════════════════════════════════════
// B. The phone answer and the key-to-loop map
// ═══════════════════════════════════════════════════════════════════════════

describe('B. the phone answer and which key wakes which loop', () => {
  it('the phone group rides with the queues; its answer is read strictly (a missing or mistyped key is unreadable)', () => {
    expect(RUNTIME_GROUPS.phone).toEqual(['queues', 'phone']);
    const ok = parseWorkProbeAnswer(rawAnswer({ due_exists: true }), ['queues', 'phone']);
    expect(ok?.phone?.dueExists).toBe(true);
    expect(parseWorkProbeAnswer({ ...rawAnswer(), phone: null }, ['queues', 'phone'])).toBeNull();
    for (const key of ['control_present', 'halted', 'test_gate', 'due_exists', 'expired_attempt_leases', 'appointments_overdue', 'live_attempts', 'sweeps']) {
      const raw = rawAnswer();
      const phone = { ...(raw.phone as Record<string, unknown>) };
      delete phone[key];
      expect(parsePhoneProbeAnswer(phone), key).toBeNull();
      expect(parsePhoneProbeAnswer({ ...(raw.phone as Record<string, unknown>), [key]: 'yes' }), key).toBeNull();
    }
    const sweeps = { ...((rawAnswer().phone as { sweeps: Record<string, boolean> }).sweeps) };
    delete sweeps.stranded;
    expect(parsePhoneProbeAnswer({ ...(rawAnswer().phone as Record<string, unknown>), sweeps })).toBeNull();
    expect(parsePhoneProbeAnswer({ ...(rawAnswer().phone as Record<string, unknown>), halt_reason: 3 })).toBeNull();
    // The group not asked: not read, not required.
    expect(parseWorkProbeAnswer({ ...rawAnswer(), phone: null }, ['queues'])).not.toBeNull();
    // The knobs travel as numbers (the request drops anything else).
    expect(probeRequestBody(['phone'], { phone_due_dialable: 1, phone_reconnect_backoff_seconds: 120 }).p_params)
      .toMatchObject({ groups: ['phone'], phone_due_dialable: 1, phone_reconnect_backoff_seconds: 120 });
  });

  it('every loop of the runtime is under the probe; each sweep key wakes its own sweep', () => {
    expect([...PHONE_PROBE_LOOPS].sort()).toEqual(Object.keys(PHONE_LOOP_IDLE_ANSWER).sort());
    let now = Date.parse('2026-08-24T06:00:00.000Z');
    const work = phoneProbeWork({ queues: [PHONE_DIAL_QUEUE, PHONE_ASSESSMENT_QUEUE], windowOpen: () => true, reconcileActive: true, now: () => now });
    const read = (p: PhoneAnswerOverrides, q: string[] = []) => work(parseWorkProbeAnswer(rawAnswer(p, q), ['queues', 'phone']) as WorkProbeAnswer);
    const idle = read({});
    for (const name of PHONE_PROBE_LOOPS) expect(idle.get(name), name).toBeNull();
    const busy = read({
      due_exists: true, expired_attempt_leases: true, appointments_overdue: true, live_attempts: true,
      sweeps: { dayroll: true, sameday: true, orphansess: true, stranded: true, recstrand: true, partialfin: true },
    }, [PHONE_ASSESSMENT_QUEUE, 'ashby.signal']);
    expect(busy.get('phone-dial')).toEqual({ sig: PHONE_ASSESSMENT_QUEUE, fresh: false });
    expect(busy.get('phone-due')).toEqual({ sig: expect.stringMatching(/^due\.\d+$/), fresh: true });
    expect(busy.get('phone-reclaim')).toEqual({ sig: expect.stringMatching(/^expired_attempt_leases\.\d+$/), fresh: true });
    expect(busy.get('phone-maintain')).toBe('appointments_overdue');
    expect(busy.get('phone-dayroll')).toBe('dayroll');
    expect(busy.get('phone-sameday')).toBe('sameday');
    expect(busy.get('phone-orphansess')).toBe('orphansess');
    expect(busy.get('phone-stranded')).toBe('stranded');
    expect(busy.get('phone-recstrand')).toBe('recstrand');
    expect(busy.get('phone-partial-finalize')).toBe('partialfin');
    expect(busy.get('phone-reconcile')).toBe('live_attempts');
    // The due and reclaim signatures change with every answer (no over-report cool-down can hold them).
    const first = read({ due_exists: true }).get('phone-due') as { sig: string };
    expect((read({ due_exists: true }).get('phone-due') as { sig: string }).sig).not.toBe(first.sig);
    // Without `full` the five long-grace sweeps wait (false); partialfin is still read.
    const ordinary = read({ notFull: true, sweeps: { partialfin: true } });
    for (const loop of ['phone-dayroll', 'phone-sameday', 'phone-orphansess', 'phone-stranded', 'phone-recstrand']) {
      expect(ordinary.get(loop), loop).toBe(false);
    }
    expect(ordinary.get('phone-partial-finalize')).toBe('partialfin');
    void now;
    // The reconcile is not woken when it is not configured to run at all.
    const quiet = phoneProbeWork({ queues: [], windowOpen: () => true, reconcileActive: false});
    expect(quiet(parseWorkProbeAnswer(rawAnswer({ live_attempts: true }), ['queues', 'phone']) as WorkProbeAnswer).get('phone-reconcile')).toBeNull();
  });

  it('the due pass is woken only as it would run: window open, lane running (or a test gate under an operator pause)', () => {
    let open = true;
    const work = phoneProbeWork({ queues: [], windowOpen: () => open, reconcileActive: true});
    const due = (p: PhoneAnswerOverrides) => work(parseWorkProbeAnswer(rawAnswer({ due_exists: true, ...p }), ['queues', 'phone']) as WorkProbeAnswer).get('phone-due');
    expect(due({})).toMatchObject({ sig: expect.stringMatching(/^due\./) });
    expect(due({ halted: true, halt_reason: 'operator_pause' })).toBeNull();
    expect(due({ halted: true, halt_reason: 'legal_hold', test_gate: true })).toBeNull();
    expect(due({ halted: true, halt_reason: 'operator_pause', test_gate: true })).toMatchObject({ sig: expect.stringMatching(/^due\./) });
    expect(due({ test_gate: true })).toBeNull(); // a gate while running freezes the lane (the pass answers halted)
    expect(due({ control_present: false, halted: true, halt_reason: 'halt_unreadable' })).toBeNull();
    expect(due({ due_exists: false })).toBeNull();
    open = false;
    // Outside the window the work WAITS (false): neither a wake nor a "no" (no safety run all night).
    expect(due({})).toBe(false);
    expect(due({ due_exists: false })).toBe(false);
  });
});

// ═══════════════════════════════════════════════════════════════════════════
// C. The correctness bounds
// ═══════════════════════════════════════════════════════════════════════════

describe('C. the bounds', () => {
  it('a backlog is dialled at EXACTLY the instants it is dialled with the switch off (the dial pace is unchanged)', async () => {
    const run = async (source: NodeJS.ProcessEnv): Promise<number[]> => {
      const w = world();
      w.due = [dueRow(1), dueRow(2), dueRow(3)];
      const c = calls();
      const rt = build({ w, c, source });
      if (source.PHONE_PROBE === 'on') probeOf(rt, () => rawAnswer({ due_exists: true })).handle.start();
      rt.scheduler.start();
      await vi.advanceTimersByTimeAsync(300_000);
      expect(rt.snapshot().lastDue?.offered).toBeGreaterThan(0);
      if (rt.probeGate) expect(rt.probeGate.mode()).toBe('probe');
      while (live.length > 0) await live.shift()!.stop();
      return c.due;
    };
    const off = await run(OFF);
    vi.setSystemTime(new Date('2026-08-24T06:00:00.000Z'));
    const on = await run(ON);
    expect(off.length).toBeGreaterThanOrEqual(25);
    expect(on).toEqual(off);
  });

  it('a pass that only HELD rows for the dial gap keeps its cadence too: somebody is waiting for the gap to open', async () => {
    const run = async (source: NodeJS.ProcessEnv): Promise<number[]> => {
      const w = world();
      w.due = [dueRow(1), dueRow(2)];
      const c = calls();
      const rt = build({ w, c, source, gap: 60 });
      if (source.PHONE_PROBE === 'on') probeOf(rt, () => rawAnswer({ due_exists: true })).handle.start();
      rt.scheduler.start();
      await vi.advanceTimersByTimeAsync(300_000);
      expect(rt.snapshot().lastDue).toMatchObject({ offered: 0, skipped: { dial_gap_held: 2 } });
      if (rt.probeGate) expect(rt.probeGate.mode()).toBe('probe');
      while (live.length > 0) await live.shift()!.stop();
      return c.due;
    };
    const off = await run(OFF);
    vi.setSystemTime(new Date('2026-08-24T06:00:00.000Z'));
    const on = await run(ON);
    expect(off.length).toBeGreaterThan(10);
    expect(on).toEqual(off);
  });

  it('a row that becomes due is picked up within one probe interval plus the wake (today: within the 15 s due interval)', async () => {
    const w = world();
    const c = calls();
    const rt = build({ w, c, source: ON });
    let due = false;
    probeOf(rt, () => rawAnswer({ due_exists: due })).handle.start();
    rt.scheduler.start();
    await vi.advanceTimersByTimeAsync(60_000);
    const worst: number[] = [];
    for (const offset of [0, 1_300, 4_700, 9_100]) {
      await vi.advanceTimersByTimeAsync(offset);
      const before = c.due.length;
      const t0 = Date.now();
      due = true;
      w.due = [dueRow(1)];
      while (c.due.length === before && Date.now() - t0 < 60_000) await vi.advanceTimersByTimeAsync(100);
      worst.push(c.due[before]! - t0);
      // The row is dialled: the probe stops reporting it, the loop goes quiet again.
      due = false;
      w.due = [];
      await vi.advanceTimersByTimeAsync(60_000);
    }
    expect(Math.max(...worst)).toBeLessThanOrEqual(10_300);
    expect(Math.max(...worst)).toBeLessThan(15_000);
  });

  it('an expired attempt lease is reclaimed within one probe interval plus the wake (bound: reclaimMs x 2 <= lease)', async () => {
    const w = world();
    const c = calls();
    const rt = build({ w, c, source: ON });
    let expired = false;
    probeOf(rt, () => rawAnswer({ expired_attempt_leases: expired })).handle.start();
    rt.scheduler.start();
    await vi.advanceTimersByTimeAsync(45_000);
    const before = c.reclaims.length;
    const t0 = Date.now();
    expired = true;
    w.reclaimable = 1;
    while (c.reclaims.length === before && Date.now() - t0 < 60_000) await vi.advanceTimersByTimeAsync(100);
    expect(c.reclaims[before]! - t0).toBeLessThanOrEqual(10_300);
  });

  it('outside the IST window the probe never wakes the due pass (only the 10.5 min safety floor runs it); it runs within one interval of the window opening', async () => {
    // 21:30 IST on a day under the permanent 09:00-21:00 window (the reviewed all-day allowance ended
    // on 2026-09-09): the window is closed.
    vi.setSystemTime(new Date('2026-12-14T16:00:00.000Z'));
    const w = world();
    w.due = [dueRow(1)];
    const c = calls();
    const rt = build({ w, c, source: ON });
    probeOf(rt, () => rawAnswer({ due_exists: true })).handle.start();
    rt.scheduler.start();
    await vi.advanceTimersByTimeAsync(30_000);
    const afterBoot = c.due.length; // the boot run only
    expect(afterBoot).toBeLessThanOrEqual(1);
    // To 08:59:50 IST next morning (11.5 h): today the pass runs every 7.5 to 15 s all night (about
    // 3,700 passes); under the probe only the gate's safety floor (no run for 10 min + 30 s) runs it.
    const open = Date.parse('2026-12-15T03:30:00.000Z');
    const nightMs = open - 10_000 - Date.now();
    await vi.advanceTimersByTimeAsync(nightMs);
    const night = c.due.length - afterBoot;
    expect(night).toBeLessThanOrEqual(Math.ceil(nightMs / 630_000) + 1);
    // Every one of those passes found the window closed and offered nothing.
    expect(rt.snapshot().lastDue?.offered).toBe(0);
    const beforeOpen = c.due.length;
    await vi.advanceTimersByTimeAsync(10_000);
    const t0 = Date.now();
    while (c.due.length === beforeOpen && Date.now() - t0 < 60_000) await vi.advanceTimersByTimeAsync(100);
    expect(c.due.length).toBeGreaterThan(beforeOpen);
    expect(c.due[beforeOpen]! - open).toBeLessThanOrEqual(10_300);
    expect(rt.snapshot().lastDue?.offered).toBeGreaterThan(0);
  });

  it('the halt is still read by the pass itself: a probe that says "running" cannot make a halted lane dial', async () => {
    const w = world();
    w.due = [dueRow(1)];
    w.halted = true; // phone_backlog says halted; the probe (stale) says running
    const c = calls();
    const rt = build({ w, c, source: ON });
    probeOf(rt, () => rawAnswer({ due_exists: true })).handle.start();
    rt.scheduler.start();
    await vi.advanceTimersByTimeAsync(120_000);
    expect(rt.snapshot().lastDue?.status).toBe('halted');
    expect(c.due.length).toBe(0); // the pass returned at the halt, before reading a row
  });
});

// ═══════════════════════════════════════════════════════════════════════════
// D. Silence when idle; probe-then-claim; release on stop
// ═══════════════════════════════════════════════════════════════════════════

describe('D. silent when idle', () => {
  it('idle: after its boot run no loop makes a request, and no sweep claims its lease, for nine minutes', async () => {
    const w = world();
    const c = calls();
    const rt = build({ w, c, source: ON });
    probeOf(rt, () => rawAnswer({})).handle.start();
    rt.scheduler.start();
    await vi.advanceTimersByTimeAsync(61_000); // every loop has booted (the slowest stagger is 60 s)
    const snap = { due: c.due.length, claims: c.claims.length, reclaims: c.reclaims.length, expires: c.expires, queue: c.queueClaims, backlog: c.backlog };
    expect(snap.claims).toBe(7); // the seven sweeps' boot runs
    await vi.advanceTimersByTimeAsync(9 * 60_000 - 61_000);
    expect({ due: c.due.length, claims: c.claims.length, reclaims: c.reclaims.length, expires: c.expires, queue: c.queueClaims, backlog: c.backlog })
      .toEqual(snap);
    // The timers still fire (the health view still sees each loop tick), at no cost.
    expect(ticks(rt, 'phone-due')).toBeGreaterThan(40);
    expect(rt.probeGate!.mode()).toBe('probe');
  });

  it('probe-then-claim: only the sweep whose key is true claims its lease; one that finds nothing waits out the cool-down', async () => {
    const w = world();
    const c = calls();
    const rt = build({ w, c, source: ON });
    let dayroll = false;
    probeOf(rt, () => rawAnswer({ sweeps: { dayroll } })).handle.start();
    rt.scheduler.start();
    await vi.advanceTimersByTimeAsync(61_000);
    const boot = c.claims.length;
    dayroll = true;
    w.sweepWork.dayroll = 2; // the sweep rolls two rows, then nothing is left
    await vi.advanceTimersByTimeAsync(11_000);
    const after = c.claims.slice(boot);
    expect(after.map((x) => x.sweep)).toEqual(['dayroll']);
    w.sweepWork.dayroll = 0;
    // It did work, so it runs again at its own cadence (<= 60 s), finds nothing, and stops claiming.
    await vi.advanceTimersByTimeAsync(60_000);
    const dayrolls = (): number => c.claims.filter((x) => x.sweep === 'dayroll').length;
    const settled = dayrolls();
    expect(c.claims.slice(boot).every((x) => x.sweep === 'dayroll')).toBe(true);
    // The probe keeps over-reporting: the S4 cool-down (10, 20, 40 s, then 50 s) spaces the claims to
    // about today's rate (one every 45 s at this jitter: about 13 in ten minutes), never a hot loop.
    const before = Date.now();
    await vi.advanceTimersByTimeAsync(600_000);
    expect(dayrolls() - settled).toBeLessThanOrEqual(15);
    // Every other sweep claims only at its safety floor (10.5 min after its last run, at its next tick
    // whether or not the beat window is open: N1), so at most once in these ten minutes.
    const others = c.claims.filter((x) => x.sweep !== 'dayroll' && x.at > before);
    for (const name of new Set(others.map((x) => x.sweep))) {
      expect(others.filter((x) => x.sweep === name).length, name).toBeLessThanOrEqual(1);
    }
  });

  it('stop() releases every sweep lease this process claimed, after the scheduler has stopped', async () => {
    const w = world();
    const c = calls();
    const rt = build({ w, c, source: ON });
    probeOf(rt, () => rawAnswer({})).handle.start();
    rt.scheduler.start();
    await vi.advanceTimersByTimeAsync(61_000);
    while (live.length > 0) await live.shift()!.stop();
    const releases = c.rpc.filter((r) => r.fn === 'release_phone_sweep');
    expect(releases.map((r) => (r.args as { p_sweep: string }).p_sweep).sort())
      .toEqual(['dayroll', 'orphansess', 'partialfin', 'reconcile', 'recstrand', 'sameday', 'stranded']);
    for (const r of releases) expect((r.args as { p_owner: string }).p_owner).toBe('phone-test-owner');
    // No claim after the releases (the scheduler had stopped).
    const lastClaim = Math.max(...c.claims.map((x) => x.at));
    expect(lastClaim).toBeLessThanOrEqual(Date.now());
    expect(rt.scheduler.running()).toBe(false);
  });

  it('a release that fails never breaks the stop', async () => {
    const c = calls();
    const probe = createPhoneProbe({
      source: ON, client: { rpc: async () => { throw new Error('down'); } }, owner: 'o', queues: [],
      windowOpen: () => true, reconcileActive: () => true, params: () => ({}),
    });
    probe.noteSweepHeld('dayroll');
    await expect(probe.releaseHeldSweeps()).resolves.toBe(0);
    const none = createPhoneProbe({ source: ON, client: {}, owner: 'o', queues: [], windowOpen: () => true, reconcileActive: () => true, params: () => ({}) });
    none.noteSweepHeld('dayroll');
    await expect(none.releaseHeldSweeps()).resolves.toBe(0);
    expect(c.rpc).toEqual([]);
  });
});

// ═══════════════════════════════════════════════════════════════════════════
// E. Fail-safes: every fallback is today's cadence
// ═══════════════════════════════════════════════════════════════════════════

describe('E. fail-safes', () => {
  /** Due passes and dayroll claims over `ms`, measured from now. */
  async function rate(c: Calls, ms: number): Promise<{ due: number; claims: number }> {
    const d = c.due.length;
    const k = c.claims.filter((x) => x.sweep === 'dayroll').length;
    await vi.advanceTimersByTimeAsync(ms);
    return { due: c.due.length - d, claims: c.claims.filter((x) => x.sweep === 'dayroll').length - k };
  }

  it('degraded: three probe errors put the phone loops back on today\'s cadence; five answers restore the probe', async () => {
    const w = world();
    const c = calls();
    const rt = build({ w, c, source: ON });
    let fail = false;
    probeOf(rt, () => (fail ? 'error' : rawAnswer({}))).handle.start();
    rt.scheduler.start();
    await vi.advanceTimersByTimeAsync(120_000);
    expect((await rate(c, 120_000)).due).toBe(0);
    fail = true;
    // One failed probe already passes every tick through; three in a row (the probe backs off: about
    // 10, 19 and 38 s apart) set `degraded`.
    await vi.advanceTimersByTimeAsync(20_000);
    expect(rt.probeGate!.snapshot().failing).toBe(true);
    await vi.advanceTimersByTimeAsync(100_000);
    expect(rt.probeGate!.mode()).toBe('degraded');
    const degraded = await rate(c, 120_000);
    expect(degraded.due).toBeGreaterThanOrEqual(9); // every 11.25 s, as today
    expect(degraded.claims).toBeGreaterThanOrEqual(2); // the sweeps claim on every tick, as today
    fail = false;
    await vi.advanceTimersByTimeAsync(180_000);
    expect(rt.probeGate!.mode()).toBe('probe');
  });

  it('silent: with no probe answering at all, every tick runs as today after 30 s', async () => {
    const w = world();
    const c = calls();
    const rt = build({ w, c, source: ON });
    rt.scheduler.start(); // no probe runner: the gate never hears an answer
    await vi.advanceTimersByTimeAsync(40_000);
    const silent = await rate(c, 120_000);
    expect(silent.due).toBeGreaterThanOrEqual(9);
    expect(silent.claims).toBeGreaterThanOrEqual(2);
  });

  it('miss: two safety runs in a row that find work the probe denied return the phone runtime to today\'s cadence for good', async () => {
    const w = world();
    const c = calls();
    const rt = build({ w, c, source: ON });
    probeOf(rt, () => rawAnswer({})).handle.start(); // the probe never reports an expired lease
    rt.scheduler.start();
    await vi.advanceTimersByTimeAsync(61_000);
    w.reclaimAlternate = true; // ...but every other reclaim finds one: the predicate has drifted
    await vi.advanceTimersByTimeAsync(12 * 60_000);
    expect(rt.probeGate!.mode()).toBe('miss');
    expect(rt.probeGate!.snapshot().suspects).toBeGreaterThanOrEqual(2);
    const after = await rate(c, 120_000);
    expect(after.due).toBeGreaterThanOrEqual(9);
    expect(after.claims).toBeGreaterThanOrEqual(2);
  });
});

// ═══════════════════════════════════════════════════════════════════════════
// F. The diagnostics re-read
// ═══════════════════════════════════════════════════════════════════════════

describe('F. the due pass reads the test gate once a pass with the switch on (twice with it off)', () => {
  it('legacy reads: activeTestGate once a pass on, twice a pass off', async () => {
    for (const [source, perPass] of [[OFF, 2], [ON, 1]] as const) {
      const w = world();
      w.due = [dueRow(1)];
      const c = calls();
      const rt = build({ w, c, source });
      if (source.PHONE_PROBE === 'on') probeOf(rt, () => rawAnswer({ due_exists: true })).handle.start();
      rt.scheduler.start();
      await vi.advanceTimersByTimeAsync(60_000);
      expect(c.due.length).toBeGreaterThan(3);
      expect(c.gateReads.length).toBe(c.due.length * perPass);
      while (live.length > 0) await live.shift()!.stop();
    }
  });

  it('PHONE_DUE_GATE_MODE=gate: one phone_due_gate read and no table re-read with the switch on', async () => {
    for (const [source, extraTableReads] of [[OFF, true], [ON, false]] as const) {
      const w = world();
      w.due = [dueRow(1)];
      const c = calls();
      const rt = build({ w, c, source, gateMode: true });
      if (source.PHONE_PROBE === 'on') probeOf(rt, () => rawAnswer({ due_exists: true })).handle.start();
      rt.scheduler.start();
      await vi.advanceTimersByTimeAsync(60_000);
      // gateReads counts BOTH the RPC (dueGate) and the table read (activeTestGate).
      const tableReads = c.gateReads.length - c.due.length;
      expect(c.due.length).toBeGreaterThan(3);
      expect(tableReads > 0).toBe(extraTableReads);
      while (live.length > 0) await live.shift()!.stop();
    }
  });
});

// ═══════════════════════════════════════════════════════════════════════════
// G. Review round (S1 to N3)
// ═══════════════════════════════════════════════════════════════════════════

describe('G. review round', () => {
  /** The instants of the due reads (a pass reads once per round) while rows were due. */
  const offering = (c: Calls, from: number): number[] => c.due.filter((t) => t >= from);

  it('S3: real passes (a 12 s due read), idle to busy to idle to busy: every pass after the first starts one read plus today\'s base delay after the previous, exactly as with the switch off; never 0.2 s', async () => {
    const run = async (source: NodeJS.ProcessEnv): Promise<{ starts: number[]; t0: number }> => {
      vi.setSystemTime(new Date('2026-08-24T06:00:00.000Z'));
      const t0 = Date.now();
      const w = world();
      w.dueReadMs = 12_000;
      const c = calls();
      const rt = build({ w, c, source });
      let due = false;
      if (source.PHONE_PROBE === 'on') probeOf(rt, () => rawAnswer({ due_exists: due })).handle.start();
      rt.scheduler.start();
      await vi.advanceTimersByTimeAsync(60_000);
      const starts: number[] = [];
      for (const phase of [0, 1]) {
        const from = Date.now();
        due = true;
        w.due = [dueRow(1), dueRow(2), dueRow(3)];
        await vi.advanceTimersByTimeAsync(150_000);
        // Busy: the passes that read rows, from the first after the work appeared.
        starts.push(...offering(c, from).filter((t) => t < Date.now()));
        due = false;
        w.due = [];
        await vi.advanceTimersByTimeAsync(90_000 + phase * 7_000);
      }
      // Let a read still in flight finish on the fake clock before stopping (stop waits for it).
      w.dueReadMs = 0;
      await vi.advanceTimersByTimeAsync(13_000);
      for (const rtStop of live.splice(0)) {
        const stopping = rtStop.stop();
        await vi.advanceTimersByTimeAsync(5_000);
        await stopping;
      }
      return { starts, t0 };
    };
    const off = await run(OFF);
    const on = await run(ON);
    const gaps = (xs: number[]): number[] => xs.slice(1).map((x, i) => x - xs[i]!).filter((g) => g < 60_000);
    const offGaps = gaps(off.starts);
    const onGaps = gaps(on.starts);
    const msg = `off ${offGaps.join(',')} | on ${onGaps.join(',')}`;
    expect(offGaps.length, msg).toBeGreaterThanOrEqual(8);
    expect(onGaps.length, msg).toBeGreaterThanOrEqual(8);
    // While the lane is busy each pass starts one read plus the base delay after the previous one,
    // switch off or on: the same spacings, and never sooner (no re-run 0.2 s after a pass ends).
    const offSet = new Set(offGaps);
    expect(onGaps.every((g) => offSet.has(g)), msg).toBe(true);
    expect(Math.min(...onGaps), msg).toBeGreaterThanOrEqual(Math.min(...offGaps));
    // (A gap of exactly 12 s is the same pass's second round reading again, with the switch off too;
    // a re-run 0.2 s after a pass would show as 12.2 s, a spacing the switch-off run never has.)
    expect(onGaps.every((g) => g === 12_000 || g === 23_250), msg).toBe(true);
  }, 120_000);

  it('S4: 1,000 answers 9 to 10 s apart, every one a due row the woken pass could not offer: every answer wakes it (no wake later than one interval)', async () => {
    let now = Date.parse('2026-08-24T06:00:00.000Z');
    const wakes: number[] = [];
    let pendingWake = false;
    const gate = probeGateFor('phone', {
      loops: ['phone-due'],
      workOf: phoneProbeWork({ queues: [], windowOpen: () => true, reconcileActive: true, now: () => now }),
      source: ON,
      now: () => now,
      log: () => {},
    });
    const loop = gate.wrap({ name: 'phone-due', intervalMs: 15_000, tick: async () => false });
    gate.bind({ wake: () => { wakes.push(now); pendingWake = true; return true; } });
    await loop.tick(); // boot
    let random = 7;
    const answer = parseWorkProbeAnswer(rawAnswer({ due_exists: true }), ['queues', 'phone']) as WorkProbeAnswer;
    for (let i = 0; i < 1_000; i += 1) {
      random = (random * 1103515245 + 12345) % 2147483648;
      now += 9_000 + (random % 1_000);
      gate.onAnswer(answer, now);
      if (pendingWake) {
        pendingWake = false;
        now += 200;
        await loop.tick(); // found nothing: an over-report, which sets the cool-down for THAT signature
      }
    }
    expect(wakes.length).toBe(1_000);
    const worst = Math.max(...wakes.slice(1).map((w, i) => w - wakes[i]!));
    expect(worst).toBeLessThanOrEqual(10_200);
  });

  it('S2a: an operator resume with nothing due clears the "holding" state within one probe interval plus the wake; a pause shows within the same', async () => {
    const w = world();
    w.halted = true;
    const c = calls();
    const rt = build({ w, c, source: ON });
    registerPhoneRuntime(rt);
    let halted = true;
    probeOf(rt, () => rawAnswer({ halted, halt_reason: halted ? 'operator_pause' : null })).handle.start();
    rt.scheduler.start();
    await vi.advanceTimersByTimeAsync(120_000);
    expect(phoneRuntimeDegradeReasons(phoneRuntimeView())).toContain('phone_due_halted');
    // Resume: nothing is due, so only the refresh can run the pass.
    halted = false;
    w.halted = false;
    const t0 = Date.now();
    while (phoneRuntimeDegradeReasons(phoneRuntimeView()).includes('phone_due_halted') && Date.now() - t0 < 120_000) {
      await vi.advanceTimersByTimeAsync(100);
    }
    expect(Date.now() - t0).toBeLessThanOrEqual(10_300);
    // Pause again: shown within the same bound.
    await vi.advanceTimersByTimeAsync(60_000);
    halted = true;
    w.halted = true;
    const t1 = Date.now();
    while (!phoneRuntimeDegradeReasons(phoneRuntimeView()).includes('phone_due_halted') && Date.now() - t1 < 120_000) {
      await vi.advanceTimersByTimeAsync(100);
    }
    expect(Date.now() - t1).toBeLessThanOrEqual(10_300);
    // And it does not keep waking the pass once health agrees with the switch.
    const before = rt.probeGate!.snapshot().loops.find((l) => l.name === 'phone-due')!.realTicks;
    await vi.advanceTimersByTimeAsync(120_000);
    expect(rt.probeGate!.snapshot().loops.find((l) => l.name === 'phone-due')!.realTicks - before).toBeLessThanOrEqual(1);
  });

  it('S2b: a sweep that fails retries at today\'s cadence and clears its fault within today\'s bound (60 s)', async () => {
    const w = world();
    const c = calls();
    const rt = build({ w, c, source: ON });
    registerPhoneRuntime(rt);
    let dayroll = false;
    probeOf(rt, () => rawAnswer({ sweeps: { dayroll } })).handle.start();
    rt.scheduler.start();
    await vi.advanceTimersByTimeAsync(61_000);
    w.sweepFailures.dayroll = 1;
    dayroll = true;
    await vi.advanceTimersByTimeAsync(11_000);
    dayroll = false; // the probe no longer reports it: only the fault keeps the sweep running
    expect(rt.snapshot().sweepNotOk.dayroll).toBe(true);
    expect(phoneRuntimeView().sweeps_not_ok).toContain('dayroll');
    const t0 = Date.now();
    while (rt.snapshot().sweepNotOk.dayroll && Date.now() - t0 < 600_000) await vi.advanceTimersByTimeAsync(500);
    expect(Date.now() - t0).toBeLessThanOrEqual(60_000);
    expect(phoneRuntimeView().sweeps_not_ok).not.toContain('dayroll');
  });

  it('S2c: idle for 20 minutes, at night and by day: no false stale loop, no false starvation', async () => {
    for (const at of ['2026-12-14T16:00:00.000Z', '2026-12-14T06:00:00.000Z']) {
      vi.setSystemTime(new Date(at));
      const w = world();
      const c = calls();
      const rt = build({ w, c, source: ON });
      registerPhoneRuntime(rt);
      probeOf(rt, () => rawAnswer({ notFull: true })).handle.start();
      rt.scheduler.start();
      for (let m = 0; m < 20; m += 1) {
        await vi.advanceTimersByTimeAsync(60_000);
        const reasons = phoneRuntimeDegradeReasons(phoneRuntimeView());
        expect(reasons, `${at} +${m + 1} min`).not.toContain('phone_loop_stale');
        expect(reasons, `${at} +${m + 1} min`).not.toContain('phone_due_starved');
      }
      clearPhoneRuntimeRegistration();
      while (live.length > 0) await live.shift()!.stop();
    }
  });

  it('S2: the refresh rule: an open starvation episode, or a published halt that disagrees with the switch, wakes the idle due pass once', async () => {
    let now = Date.parse('2026-08-24T06:00:00.000Z');
    let stale = true;
    const probe = createPhoneProbe({
      source: ON, client: {}, owner: 'o', queues: [], windowOpen: () => true, reconcileActive: () => true,
      params: () => ({}), now: () => now, dueNeedsRefresh: () => stale,
    });
    const wakes: string[] = [];
    const [loop] = probe.wrap([{ name: 'phone-due', intervalMs: 15_000, tick: async () => false }]);
    probe.bind({ wake: (n) => { wakes.push(n); return true; } });
    await loop!.tick(); // boot
    const idle = parseWorkProbeAnswer(rawAnswer({}), ['queues', 'phone']) as WorkProbeAnswer;
    probe.gate!.onAnswer(idle, now);
    expect(wakes).toEqual(['phone-due']);
    await loop!.tick();
    stale = false;
    now += 10_000;
    probe.gate!.onAnswer(idle, now);
    expect(wakes).toEqual(['phone-due']);
  });

  it('N1: a lease-claiming sweep whose safety floor has passed runs at its next tick even outside the beat window', async () => {
    vi.setSystemTime(new Date('2026-08-24T06:22:00.000Z')); // boot about 06:23, floor about 06:33:30: outside 06:30-06:32
    const w = world();
    const c = calls();
    const rt = build({ w, c, source: ON });
    probeOf(rt, () => rawAnswer({ notFull: true })).handle.start(); // the sweep keys are never looked at
    rt.scheduler.start();
    await vi.advanceTimersByTimeAsync(61_000);
    const boot = c.claims.filter((x) => x.sweep === 'dayroll').length;
    const bootAt = Date.now();
    await vi.advanceTimersByTimeAsync(12 * 60_000); // to about 06:35, before the 06:45 beat
    const later = c.claims.filter((x) => x.sweep === 'dayroll');
    expect(later.length).toBeGreaterThan(boot);
    const first = later[boot]!.at;
    expect(first - bootAt).toBeLessThanOrEqual(630_000 + 60_000);
    expect(new Date(first).getUTCMinutes()).toBeGreaterThanOrEqual(32); // not waiting for the beat
  });

  it('N3: the lease release on stop gives up after its deadline when the database hangs', async () => {
    vi.useRealTimers();
    const probe = createPhoneProbe({
      source: ON, owner: 'o', queues: [], windowOpen: () => true, reconcileActive: () => true, params: () => ({}),
      client: { rpc: () => ({ then: () => undefined }) }, // a request that never answers
      releaseDeadlineMs: 50,
    });
    probe.noteSweepHeld('dayroll');
    probe.noteSweepHeld('stranded');
    const t0 = Date.now();
    await expect(probe.releaseHeldSweeps()).resolves.toBe(0);
    expect(Date.now() - t0).toBeLessThan(2_000);
    vi.useFakeTimers();
  });
});
