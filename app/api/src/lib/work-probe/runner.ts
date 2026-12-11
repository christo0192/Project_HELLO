/**
 * lib/work-probe/runner.ts: the `work-probe` loop (M045 S4, design 1C).
 *
 * ONE read-only RPC per process every WORK_PROBE_MS (10 s, jitter [0.9, 1.0)), asking only for the
 * key groups of the runtimes whose switch is on, and handing each successful answer to each gate,
 * which wakes the loops that have work. Built only when at least one switch is on: with every switch
 * off this module constructs nothing, starts no timer and makes no request.
 *
 * It is its own scheduler instance (metric prefix `work_probe`), started after the runtimes it drives
 * and stopped BEFORE them: `stop()` first marks every gate stopped (so no wake is issued once stop
 * begins), then stops its loop and awaits an in-flight probe. It holds no lease, row or lock.
 *
 * FAIL-SAFE 1 (design 1C): 3 probe failures in a row (an RPC error, a thrown call, or an unreadable
 * or partial answer) put every gate in `degraded` (each runtime back to today's cadence), logged
 * once as `work_probe_degraded`; 5 successes in a row restore them (`work_probe_restored`). A failed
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

export interface WorkProbeHandle {
  readonly scheduler: LoopSchedulerHandle;
  readonly groups: readonly ProbeGroup[];
  start(): void;
  /** Gates first (no wake after this begins), then the loop; awaits an in-flight probe. */
  stop(): Promise<void>;
  /** One probe, outside the timer (tests). Resolves true on a usable answer. */
  probeOnce(): Promise<boolean>;
  snapshot(): { degraded: boolean; consecutiveErrors: number; consecutiveOk: number; answers: number; errors: number };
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
  const groups = [...new Set(gates.flatMap((g) => RUNTIME_GROUPS[g.runtime]))].sort() as ProbeGroup[];
  const params: WorkProbeParams = Object.assign({}, ...gates.map((g) => g.params));
  const body = probeRequestBody(groups, params);

  let stopping = false;
  let degraded = false;
  let consecutiveErrors = 0;
  let consecutiveOk = 0;
  let answers = 0;
  let errors = 0;

  const safeLog: ProbeGateLog = (level, meta) => {
    try { log(level, meta); } catch { /* never breaks the probe */ }
  };

  const failed = (): void => {
    errors += 1;
    consecutiveErrors += 1;
    consecutiveOk = 0;
    if (!degraded && consecutiveErrors >= WORK_PROBE_FAILSAFE.degradeAfterErrors) {
      degraded = true;
      for (const g of gates) g.setDegraded(true);
      safeLog('warn', { error_category: 'work_probe_degraded', error_type: 'consecutive_errors' });
    }
  };

  const succeeded = (answer: WorkProbeAnswer, atMs: number): void => {
    answers += 1;
    consecutiveErrors = 0;
    consecutiveOk += 1;
    if (degraded && consecutiveOk >= WORK_PROBE_FAILSAFE.restoreAfterSuccesses) {
      degraded = false;
      for (const g of gates) g.setDegraded(false);
      safeLog('info', { error_category: 'work_probe_restored', error_type: 'consecutive_successes' });
    }
    for (const g of gates) {
      try { g.onAnswer(answer, atMs); } catch { /* one gate never stops the others */ }
    }
  };

  const probeOnce = async (): Promise<boolean> => {
    if (stopping) return false;
    let answer: WorkProbeAnswer | null = null;
    try {
      const { data, error } = await options.rpc(body);
      if (!error) answer = parseWorkProbeAnswer(data, groups);
    } catch {
      answer = null;
    }
    // Stop began while the request was in flight: no wake, no state change.
    if (stopping) return false;
    if (answer === null) {
      failed();
      return false;
    }
    succeeded(answer, now());
    return true;
  };

  const scheduler = createLoopScheduler({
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
        if (stopping) return false;
        // Sanitized: the reason is in the counters, never a provider message.
        throw new Error('work_probe_unanswered');
      },
    }],
  });

  return {
    scheduler,
    groups,
    start: () => {
      if (!stopping) scheduler.start();
    },
    async stop() {
      stopping = true;
      for (const g of gates) g.stop();
      await scheduler.stop();
    },
    probeOnce,
    snapshot: () => ({ degraded, consecutiveErrors, consecutiveOk, answers, errors }),
  };
}
