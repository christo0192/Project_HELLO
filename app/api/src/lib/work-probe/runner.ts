/**
 * lib/work-probe/runner.ts: the `work-probe` loop (M045 S4, design 1C).
 *
 * ONE read-only RPC per process every WORK_PROBE_MS (10 s, jitter [0.9, 1.0)), handing each good
 * answer to each gate, which wakes the loops that have work. Built only when at least one switch is
 * on: with every switch off this module constructs nothing, starts no timer and makes no request.
 *
 * THE REQUEST IS REBUILT ON EVERY PROBE from the gates that will use the answer: a gate that is in
 * `miss` (its runtime is back on today's cadence for good) or stopped contributes no group, queue
 * name or knob, so its keys cost the database nothing; when no gate is left the probe loop stops
 * itself and makes no further call. `since` is the previous answer's `at` (the database's clock, so
 * `queues_fresh` never depends on this machine's clock); one probe in six (about once a minute, the
 * claim's own cadence today) asks for the `full` Ashby progress checks.
 *
 * An answer is stamped with the instant its request STARTED (what it describes is at least that
 * old), and an answer that took longer than one probe interval is dropped as a failure.
 *
 * It is its own scheduler instance (metric prefix `work_probe`), started after the runtimes it drives
 * and stopped BEFORE them: `stop()` first marks every gate stopped (so no wake is issued once stop
 * begins), then stops its loop and awaits an in-flight probe. It holds no lease, row or lock.
 *
 * FAIL-SAFE. ANY failed probe (an RPC error, a thrown call, a slow, unreadable or partial answer)
 * sets every gate failing at once: their loops poll at today's cadence until the next good answer,
 * so one or two errors never delay work. 3 failures in a row also put every gate in `degraded`
 * (logged once, `work_probe_degraded`) until 5 successes in a row (`work_probe_restored`). A failed
 * probe throws, so the scheduler backs the probe off as any loop (10, 20, 40, then 60 s at most).
 */

import { createLoopScheduler, type LoopSchedulerHandle } from '../scheduler.js';
import {
  RUNTIME_GROUPS,
  parseWorkProbeAnswer,
  probeRequestBody,
  type ProbeGroup,
  type WorkProbeAnswer,
  type WorkProbeParams,
} from './answer.js';
import { WORK_PROBE_FAILSAFE, loadWorkProbeConfig, type WorkProbeConfig } from './config.js';
import type { ProbeGate, ProbeGateLog } from './gate.js';

export const WORK_PROBE_LOOP = 'work-probe';

/** The RPC seam: production passes `(body) => supabase.rpc('work_probe', body)`. */
export type WorkProbeRpc = (body: { p_params: Record<string, unknown> }) => PromiseLike<{ data: unknown; error: unknown }>;

export interface WorkProbeOptions {
  gates: ReadonlyArray<ProbeGate | null | undefined>;
  rpc: WorkProbeRpc;
  config?: WorkProbeConfig;
  log?: ProbeGateLog;
  /** Test seams for the scheduler's timers, jitter and clock. */
  scheduler?: {
    setTimer?: (fn: () => void, ms: number) => { unref?: () => void };
    clearTimer?: (handle: unknown) => void;
    random?: () => number;
    now?: () => number;
  };
}

export interface WorkProbeSnapshot {
  running: boolean;
  /** True once no gate wants answers: the loop stopped itself. */
  idle: boolean;
  degraded: boolean;
  consecutiveErrors: number;
  consecutiveOk: number;
  answers: number;
  errors: number;
  /** The groups the last request asked for. */
  groups: ProbeGroup[];
}

export interface WorkProbeHandle {
  readonly scheduler: LoopSchedulerHandle;
  readonly gates: readonly ProbeGate[];
  start(): void;
  /** Gates first (no wake after this begins), then the loop; awaits an in-flight probe. */
  stop(): Promise<void>;
  /** One probe, outside the timer (tests). Resolves true on a usable answer. */
  probeOnce(): Promise<boolean>;
  snapshot(): WorkProbeSnapshot;
}

/** The scheduler's jitter is 0.5 + 0.5 x r; r in [0.8, 1.0) gives the probe [0.9, 1.0) of its interval. */
export function probeJitter(random: () => number = Math.random): () => number {
  return () => 0.8 + 0.2 * Math.min(Math.max(random(), 0), 0.999999);
}

export function createWorkProbe(options: WorkProbeOptions): WorkProbeHandle | null {
  const gates = options.gates.filter((g): g is ProbeGate => g !== null && g !== undefined && g.enabled);
  if (gates.length === 0) return null;

  const config = options.config ?? loadWorkProbeConfig();
  const log: ProbeGateLog = options.log ?? (() => {});
  const now = options.scheduler?.now ?? Date.now;

  let stopping = false;
  let idle = false;
  let degraded = false;
  let consecutiveErrors = 0;
  let consecutiveOk = 0;
  let answers = 0;
  let errors = 0;
  let since: string | null = null;
  let lastGroups: ProbeGroup[] = [];

  const safeLog: ProbeGateLog = (level, meta) => {
    try { log(level, meta); } catch { /* never breaks the probe */ }
  };

  const failed = (asked: readonly ProbeGate[]): void => {
    errors += 1;
    consecutiveErrors += 1;
    consecutiveOk = 0;
    // At once: every loop polls at today's cadence until the next good answer.
    for (const g of asked) g.setFailing(true);
    if (!degraded && consecutiveErrors >= WORK_PROBE_FAILSAFE.degradeAfterErrors) {
      degraded = true;
      for (const g of gates) g.setDegraded(true);
      safeLog('warn', { error_category: 'work_probe_degraded', error_type: 'consecutive_errors' });
    }
  };

  const succeeded = (asked: readonly ProbeGate[], answer: WorkProbeAnswer, startedAt: number): void => {
    answers += 1;
    consecutiveErrors = 0;
    consecutiveOk += 1;
    if (typeof answer.at === 'string') since = answer.at;
    for (const g of asked) g.setFailing(false);
    if (degraded && consecutiveOk >= WORK_PROBE_FAILSAFE.restoreAfterSuccesses) {
      degraded = false;
      for (const g of gates) g.setDegraded(false);
      safeLog('info', { error_category: 'work_probe_restored', error_type: 'consecutive_successes' });
    }
    for (const g of asked) {
      try { g.onAnswer(answer, startedAt); } catch { /* one gate never stops the others */ }
    }
  };

  // Assigned below; the idle path only runs inside a tick, after the assignment.
  let scheduler: LoopSchedulerHandle | null = null;

  const probeOnce = async (): Promise<boolean> => {
    if (stopping || idle) return false;
    const asked = gates.filter((g) => g.wantsAnswers());
    if (asked.length === 0) {
      // Nobody will use an answer: no call, and the loop stops itself (after this tick settles).
      idle = true;
      safeLog('info', { error_category: 'work_probe_idle', error_type: 'no_gate_wants_answers' });
      queueMicrotask(() => { void scheduler?.stop(); });
      return false;
    }
    const groups = [...new Set(asked.flatMap((g) => RUNTIME_GROUPS[g.runtime]))].sort() as ProbeGroup[];
    const params: WorkProbeParams = Object.assign({}, ...asked.map((g) => g.params));
    const full = answers % WORK_PROBE_FAILSAFE.fullEveryProbes === 0;
    const body = probeRequestBody(groups, params, {
      queues: asked.flatMap((g) => g.queueNames),
      since,
      full,
    });
    lastGroups = groups;
    const startedAt = now();
    let answer: WorkProbeAnswer | null = null;
    try {
      const { data, error } = await options.rpc(body);
      // A slow answer describes a past the loops have moved on from: dropped, as a failure.
      if (!error && now() - startedAt <= config.probeMs) answer = parseWorkProbeAnswer(data, groups);
    } catch {
      answer = null;
    }
    // Stop began while the request was in flight: no wake, no state change.
    if (stopping) return false;
    if (answer === null) {
      failed(asked);
      return false;
    }
    succeeded(asked, answer, startedAt);
    return true;
  };

  const loopScheduler = createLoopScheduler({
    ...(options.scheduler ?? {}),
    random: probeJitter(options.scheduler?.random),
    metricPrefix: 'work_probe',
    loops: [{
      name: WORK_PROBE_LOOP,
      intervalMs: config.probeMs,
      // Never longer than 60 s, whatever SCHEDULER_INTERVAL_MODE says (only an error backs it off).
      idleCeilingMs: 60_000,
      tick: async () => {
        if (await probeOnce()) return true; // held at its interval while it answers
        if (stopping || idle) return false;
        // Sanitized: the reason is in the counters, never a provider message.
        throw new Error('work_probe_unanswered');
      },
    }],
  });
  scheduler = loopScheduler;

  return {
    scheduler: loopScheduler,
    gates,
    start: () => {
      if (!stopping && !idle) loopScheduler.start();
    },
    async stop() {
      stopping = true;
      for (const g of gates) g.stop();
      await loopScheduler.stop();
    },
    probeOnce,
    snapshot: () => ({
      running: loopScheduler.running(), idle, degraded, consecutiveErrors, consecutiveOk, answers, errors, groups: lastGroups,
    }),
  };
}
