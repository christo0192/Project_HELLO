/**
 * M045 S4: each runtime under its probe switch (design 1C). Construction only (nothing is started,
 * no database is reached): which loops a switch puts under the probe, which it never does, that the
 * switch off leaves every runtime as it was, and which probe key wakes which loop.
 */

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

interface CapturedLoop { name: string; tick: () => Promise<boolean> }
const captured = vi.hoisted(() => ({ loops: [] as CapturedLoop[] }));

vi.mock('../integrations/ashby/scheduler.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../integrations/ashby/scheduler.js')>();
  return {
    ...actual,
    createAshbyScheduler: (options: Parameters<typeof actual.createAshbyScheduler>[0]) => {
      captured.loops = options.loops as CapturedLoop[];
      return actual.createAshbyScheduler(options);
    },
  };
});

// ORDER MATTERS (see ashby-profile-sweep.test.ts): runtime-health before runtime-workers.
import { clearAshbySchedulerRegistration } from '../integrations/ashby/runtime-health.js';
import { ASHBY_PROGRESS_LOOP, ASHBY_TA_FEEDBACK_LOOP, createAshbyWorkers } from '../integrations/ashby/runtime-workers.js';
import { LEXY_AUTO_LOOP } from '../integrations/whatsapp/lexy-auto.js';
import { createRecordingRuntime } from '../lib/recording/runtime.js';
import { RECORDING_FINALIZE_QUEUE, type RecordingRuntimeConfig } from '../lib/recording/config.js';
import { createWorkerOrchestrationRuntime, BROWSER_FLY_APP, PHONE_FLY_APP } from '../lib/worker-orchestration-runtime.js';
import { createR1Runtime, createR1StorageRuntime } from '../lib/r1/runtime.js';
import { R1_ASSESSMENT_QUEUE } from '../lib/r1/assessment-handler.js';
import { R1_RECORDING_ERASE_QUEUE, R1_RECORDING_FINALIZE_QUEUE, R1_SWEEP_QUEUE } from '../lib/r1/recording/queues.js';
import { R1_MEET_VIDEO_QUEUE } from '../lib/r1/recording/meet-video.js';
import { Queue } from '../lib/queue/index.js';
import { MemoryAdapter } from '../lib/queue/memory-adapter.js';
import {
  ASHBY_PROBE_LOOPS,
  R1_PROBE_LOOPS,
  RECORDING_PROBE_LOOPS,
  WORKER_ORCH_PROBE_LOOPS,
  PHONE_PROBE_LOOPS, // M045 S5b
  phoneProbeWork, // M045 S5b
  ashbyProbeWork,
  inBeatWindow,
  isProbeGatedLoop,
  queueSignature,
  r1ProbeWork,
  recordingProbeWork,
  workerOrchProbeWork,
  type WorkProbeAnswer,
} from '../lib/work-probe/index.js';
import { enabledRecordingConfig } from './support/r1-recording-harness.js';

const SWITCHES = ['ASHBY_PROBE', 'R1_PROBE', 'RECORDING_PROBE', 'WORKER_ORCH_PROBE'] as const;
const noTimer = { setTimer: (() => ({ unref() {} })) as never, clearTimer: (() => undefined) as never, random: () => 0.5, now: () => 0 };

beforeEach(() => {
  captured.loops = [];
  for (const s of SWITCHES) delete process.env[s];
});
afterEach(() => {
  clearAshbySchedulerRegistration();
  for (const s of SWITCHES) delete process.env[s];
});

function ashby() {
  const workers = createAshbyWorkers({
    runtime: {
      runtimeConfig: {
        leaseSeconds: 60, signalPollMs: 5000, operationPollMs: 5000,
        reconcileIntervalMs: 900_000, reclaimIntervalMs: 60_000,
        scannerReadinessTimeoutMs: 1000, reconcileCaps: {}, reconcileAnchorDisabled: false,
      },
      queue: { enqueue: async () => ({ id: 'job' }) },
      stores: {}, materialization: {}, client: {},
      shutdown: async () => undefined,
    } as never,
    owner: 'api-test',
    scheduler: noTimer,
  });
  return { workers, loops: captured.loops };
}

const recordingConfig: RecordingRuntimeConfig = {
  enabled: true, graceSec: 60, maxAttempts: 5, concurrency: 1, sweepAdmission: 25, sweepMaxAgeSec: 604_800,
  pollMs: 60_000, sweepMs: 300_000, reclaimMs: 60_000, reclaimLimit: 25, leaseSeconds: 300, haltTtlMs: 5_000,
  reapMs: 900_000, reapAgeSec: 432_000, reapLimit: 500,
};

const gatedNames = (loops: Array<{ name: string; tick: () => Promise<boolean> }>): string[] =>
  loops.filter((l) => isProbeGatedLoop(l)).map((l) => l.name).sort();

describe('switches off (the default): every runtime exactly as before', () => {
  it('Ashby: no loop gated, no gate handed out', () => {
    const { workers, loops } = ashby();
    // The six probe loops, the reconcile, (0205) the TA feedback loop and (M052) the Lexy auto loop.
    expect(loops.map((l) => l.name).sort()).toEqual(
      [...ASHBY_PROBE_LOOPS, 'reconcile', ASHBY_TA_FEEDBACK_LOOP, LEXY_AUTO_LOOP].sort());
    expect(loops.length).toBe(9);
    expect(ASHBY_PROBE_LOOPS).not.toContain(LEXY_AUTO_LOOP);
    expect(gatedNames(loops)).toEqual([]);
    expect(workers.probeGate).toBeNull();
  });

  it('recording, worker orchestration, R1 and the R1 storage lane: no gate', () => {
    expect(createRecordingRuntime({ config: recordingConfig, client: {} as never, queue: new Queue(new MemoryAdapter()), scheduler: noTimer })!.probeGate).toBeNull();
    expect(createWorkerOrchestrationRuntime({ enabled: true, service: {} as never, scheduler: noTimer })!.probeGate).toBeNull();
    expect(createR1Runtime({
      config: { enabled: true, status: 'enabled' } as never, client: {} as never, queue: new Queue(new MemoryAdapter()),
      recordingConfig: () => ({ enabled: false, status: 'disabled' }), meetConfig: () => ({ enabled: false, status: 'disabled' }), scheduler: noTimer,
    })!.probeGate).toBeNull();
    expect(createR1StorageRuntime({
      client: {} as never, queue: new Queue(new MemoryAdapter()), recordingConfig: () => enabledRecordingConfig(), scheduler: noTimer,
    })!.probeGate).toBeNull();
  });

  it('a value other than exactly on is off', () => {
    process.env.ASHBY_PROBE = 'true';
    process.env.RECORDING_PROBE = '1';
    expect(ashby().workers.probeGate).toBeNull();
    expect(createRecordingRuntime({ config: recordingConfig, client: {} as never, queue: new Queue(new MemoryAdapter()), scheduler: noTimer })!.probeGate).toBeNull();
  });
});

describe('switches on', () => {
  it('ASHBY_PROBE: signal, questions, operation, reclaim, profile_sweep and ashby-progress; never the reconcile or the TA feedback loop', () => {
    process.env.ASHBY_PROBE = 'on';
    const { workers, loops } = ashby();
    expect(workers.probeGate).not.toBeNull();
    expect(gatedNames(loops)).toEqual([...ASHBY_PROBE_LOOPS].sort());
    expect(loops.find((l) => l.name === 'reconcile')).toBeDefined();
    expect(isProbeGatedLoop(loops.find((l) => l.name === 'reconcile')!)).toBe(false);
    expect(ASHBY_PROBE_LOOPS).toContain(ASHBY_PROGRESS_LOOP);
    // 0205: the TA feedback loop keeps its own timer. The probe reads no TA feedback state (no key in
    // ashbyProbeWork), so gating it would hold it to the safety net; what it looks for (new feedback
    // staff write in Ashby) is in Ashby, as for the reconcile; and with ASHBY_TA_FEEDBACK_ENABLED off
    // (the default) its tick returns before any read.
    expect(loops.find((l) => l.name === ASHBY_TA_FEEDBACK_LOOP)).toBeDefined();
    expect(isProbeGatedLoop(loops.find((l) => l.name === ASHBY_TA_FEEDBACK_LOOP)!)).toBe(false);
    expect(ASHBY_PROBE_LOOPS).not.toContain(ASHBY_TA_FEEDBACK_LOOP);
  });

  it('RECORDING_PROBE: the four loops, with the probe told this config\'s windows and age', () => {
    process.env.RECORDING_PROBE = 'on';
    const r = createRecordingRuntime({ config: recordingConfig, client: {} as never, queue: new Queue(new MemoryAdapter()), scheduler: noTimer })!;
    expect(r.probeGate!.snapshot().loops.map((l) => l.name).sort()).toEqual([...RECORDING_PROBE_LOOPS].sort());
    expect(r.probeGate!.params).toEqual({ reap_older_than_seconds: 432_000, recording_grace_seconds: 60, recording_max_age_seconds: 604_800 });
  });

  it('WORKER_ORCH_PROBE: the terminal release only, never the reaper (it asks Fly)', () => {
    process.env.WORKER_ORCH_PROBE = 'on';
    const r = createWorkerOrchestrationRuntime({ enabled: true, service: {} as never, scheduler: noTimer })!;
    expect(r.probeGate!.snapshot().loops.map((l) => l.name)).toEqual([...WORKER_ORCH_PROBE_LOOPS]);
    expect(r.probeGate!.snapshot().loops.map((l) => l.name)).not.toContain('worker-orchestration-reap');
  });

  it('R1_PROBE: r1-assessment, r1-status and r1-storage; never r1-sweep; the storage lane alone: r1-storage', () => {
    process.env.R1_PROBE = 'on';
    const full = createR1Runtime({
      config: { enabled: true, status: 'enabled' } as never, client: {} as never, queue: new Queue(new MemoryAdapter()),
      recordingConfig: () => ({ enabled: false, status: 'disabled' }), meetConfig: () => ({ enabled: false, status: 'disabled' }), scheduler: noTimer,
    })!;
    expect(full.probeGate!.snapshot().loops.map((l) => l.name).sort()).toEqual([...R1_PROBE_LOOPS].sort());
    const lane = createR1StorageRuntime({
      client: {} as never, queue: new Queue(new MemoryAdapter()), recordingConfig: () => enabledRecordingConfig(), scheduler: noTimer,
    })!;
    expect(lane.probeGate!.snapshot().loops.map((l) => l.name)).toEqual(['r1-storage']);
    expect(R1_PROBE_LOOPS).not.toContain('r1-sweep');
  });
});

// ── Which key wakes which loop ─────────────────────────────────────────────

const base = (over: Partial<WorkProbeAnswer> = {}): WorkProbeAnswer => ({
  queues: { names: new Set<string>(), fresh: new Set<string>(), expiredJobLeases: false },
  ashby: { opsDue: { inviteDelivery: false, scorecardWrite: false, recommendationTag: false }, profileDue: false, progressDue: false },
  r1: { enabled: true, pendingRejectsDue: false, overrideCheckDue: false, orphansDue: false },
  recording: { sweepDue: false, completedJobsToReap: false },
  worker: { terminalLeases: new Set<string>() },
  ...over,
});

describe('key to loop', () => {
  it('queueSignature: the served names that are claimable, sorted; null when none', () => {
    expect(queueSignature(new Set(['b', 'a', 'x']), ['a', 'b', 'c'])).toBe('a,b');
    expect(queueSignature(new Set(['x']), ['a'])).toBeNull();
  });

  it('Ashby: queues to their runner; lanes to the operation pass (the tag lane only with its switch on); in-memory switches applied', () => {
    let tags = false;
    const work = ashbyProbeWork({
      signalQueues: ['ashby.signal', 'ashby.import', 'ashby.ingestion', 'ashby.profile'],
      questionQueues: ['candidate.questions', 'question.parts'],
      recommendationTags: () => tags, phoneParsing: false, progressEnabled: true, progressLoop: ASHBY_PROGRESS_LOOP,
    });
    const idle = work(base());
    expect([...idle.values()].every((v) => v === null)).toBe(true);
    const busy = work(base({
      queues: { names: new Set(['ashby.import', 'question.parts', 'phone.dial']), fresh: new Set<string>(), expiredJobLeases: true },
      ashby: { opsDue: { inviteDelivery: false, scorecardWrite: true, recommendationTag: true }, profileDue: true, progressDue: true },
    }));
    expect(busy.get('signal')).toEqual({ sig: 'ashby.import', fresh: false });
    expect(busy.get('questions')).toEqual({ sig: 'question.parts', fresh: false });
    expect(busy.get('operation')).toBe('scorecard_write');
    expect(busy.get('reclaim')).toBe('expired_job_leases');
    expect(busy.get('profile_sweep')).toBeNull(); // phone parsing off: the sweep would not claim
    expect(busy.get(ASHBY_PROGRESS_LOOP)).toBe('ashby_progress_due');
    // null (not looked at without `full`): waits, neither a wake nor a "no".
    const unknown = ashbyProbeWork({
      signalQueues: [], questionQueues: [], recommendationTags: () => false, phoneParsing: true, progressEnabled: true, progressLoop: ASHBY_PROGRESS_LOOP,
    })(base({ ashby: { opsDue: { inviteDelivery: false, scorecardWrite: false, recommendationTag: false }, profileDue: null, progressDue: null } }));
    expect(unknown.get('profile_sweep')).toBe(false);
    expect(unknown.get(ASHBY_PROGRESS_LOOP)).toBe(false);
    tags = true;
    expect(work(base({ ashby: { opsDue: { inviteDelivery: false, scorecardWrite: false, recommendationTag: true }, profileDue: false, progressDue: false } }))
      .get('operation')).toBe('recommendation_tag');
  });

  it('R1: r1_settings.enabled gates assessment and status (as their own gates do), not the storage lane', () => {
    const work = r1ProbeWork({
      assessmentQueues: [R1_ASSESSMENT_QUEUE],
      storageQueues: [R1_RECORDING_FINALIZE_QUEUE, R1_RECORDING_ERASE_QUEUE, R1_SWEEP_QUEUE, R1_MEET_VIDEO_QUEUE, 'r1-meet'],
    });
    const q = { names: new Set([R1_ASSESSMENT_QUEUE, R1_SWEEP_QUEUE]), fresh: new Set<string>(), expiredJobLeases: false };
    const on = work(base({ queues: q, r1: { enabled: true, pendingRejectsDue: true, overrideCheckDue: false, orphansDue: true } }));
    expect(on.get('r1-assessment')).toEqual({ sig: R1_ASSESSMENT_QUEUE, fresh: false });
    expect(on.get('r1-status')).toBe('pending_rejects,orphans');
    expect(on.get('r1-storage')).toEqual({ sig: R1_SWEEP_QUEUE, fresh: false });
    const off = work(base({ queues: q, r1: { enabled: false, pendingRejectsDue: true, overrideCheckDue: true, orphansDue: true } }));
    expect(off.get('r1-assessment')).toBeNull();
    expect(off.get('r1-status')).toBeNull();
    expect(off.get('r1-storage')).toEqual({ sig: R1_SWEEP_QUEUE, fresh: false });
  });

  it('recording: the reap only in the 2 minutes after a quarter-hour beat; outside, its work waits (neither a wake nor a no)', () => {
    let now = Date.UTC(2026, 11, 12, 10, 15, 30);
    const work = recordingProbeWork({ finalizeQueue: RECORDING_FINALIZE_QUEUE, now: () => now });
    const a = base({
      queues: { names: new Set([RECORDING_FINALIZE_QUEUE]), fresh: new Set<string>(), expiredJobLeases: true },
      recording: { sweepDue: true, completedJobsToReap: true },
    });
    const inside = work(a);
    expect(inside.get('recording-finalize')).toEqual({ sig: RECORDING_FINALIZE_QUEUE, fresh: false });
    expect(inside.get('recording-sweep')).toBe('recording_sweep_due');
    expect(inside.get('recording-reclaim')).toBe('expired_job_leases');
    expect(inside.get('recording-reap')).toBe('completed_jobs_to_reap');
    now = Date.UTC(2026, 11, 12, 10, 20, 0);
    expect(work(a).get('recording-reap')).toBe(false);
    expect(work(base()).get('recording-reap')).toBeNull();
    expect(inBeatWindow(Date.UTC(2026, 11, 12, 10, 0, 0))).toBe(true);
    expect(inBeatWindow(Date.UTC(2026, 11, 12, 10, 1, 59))).toBe(true);
    expect(inBeatWindow(Date.UTC(2026, 11, 12, 10, 2, 0))).toBe(false);
    expect(inBeatWindow(Date.UTC(2026, 11, 12, 10, 14, 59))).toBe(false);
  });

  it('new work in a queue already reported is fresh (it overrides an over-report cool-down)', () => {
    const work = ashbyProbeWork({
      signalQueues: ['ashby.signal', 'ashby.import'], questionQueues: [], recommendationTags: () => false,
      phoneParsing: false, progressEnabled: false, progressLoop: ASHBY_PROGRESS_LOOP,
    });
    const q = { names: new Set(['ashby.signal', 'ashby.import']), fresh: new Set(['ashby.import']), expiredJobLeases: false };
    expect(work(base({ queues: q })).get('signal')).toEqual({ sig: 'ashby.import,ashby.signal', fresh: true });
  });

  it('NEW WORK IN A GATED TICK NEEDS A PROBE KEY: every governed loop of every runtime has one in its map', () => {
    const maps: Array<[readonly string[], Map<string, unknown> | ReadonlyMap<string, unknown>]> = [
      [ASHBY_PROBE_LOOPS, ashbyProbeWork({ signalQueues: ['ashby.signal'], questionQueues: ['question.parts'], recommendationTags: () => true,
        phoneParsing: true, progressEnabled: true, progressLoop: ASHBY_PROGRESS_LOOP })(base())],
      [R1_PROBE_LOOPS, r1ProbeWork({ assessmentQueues: [R1_ASSESSMENT_QUEUE], storageQueues: [R1_SWEEP_QUEUE] })(base())],
      [RECORDING_PROBE_LOOPS, recordingProbeWork({ finalizeQueue: RECORDING_FINALIZE_QUEUE })(base())],
      [WORKER_ORCH_PROBE_LOOPS, workerOrchProbeWork({ apps: [PHONE_FLY_APP] })(base())],
      // M045 S5b: the phone loops, with the phone group answered and without it.
      [PHONE_PROBE_LOOPS, phoneProbeWork({ queues: ['phone.dial', 'phone.assessment'], windowOpen: () => true, reconcileActive: true})(base({
        phone: {
          controlPresent: true, halted: false, haltReason: null, testGate: false, dueExists: false, expiredAttemptLeases: false,
          appointmentsOverdue: false, liveAttempts: false,
          sweeps: { dayroll: false, sameday: false, orphansess: false, stranded: false, recstrand: false, partialfin: false },
        },
      }))],
      [PHONE_PROBE_LOOPS, phoneProbeWork({ queues: ['phone.dial'], windowOpen: () => true, reconcileActive: true})(base())],
    ];
    for (const [loops, map] of maps) {
      for (const loop of loops) expect(map.has(loop), `${loop} has no probe key`).toBe(true);
    }
  });

  it('worker orchestration: only this runtime\'s apps', () => {
    const work = workerOrchProbeWork({ apps: [PHONE_FLY_APP, BROWSER_FLY_APP] });
    expect(work(base({ worker: { terminalLeases: new Set(['other-app']) } })).get('worker-orchestration-terminal-release')).toBeNull();
    expect(work(base({ worker: { terminalLeases: new Set([BROWSER_FLY_APP]) } })).get('worker-orchestration-terminal-release')).toBe(BROWSER_FLY_APP);
  });
});
