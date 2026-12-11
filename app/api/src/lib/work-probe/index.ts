/**
 * lib/work-probe: one read-only "is there work, and for whom?" question every 10 s drives the Ashby,
 * R1, recording and worker-orchestration loops (M045 S4, design 1C). See each module's header:
 *   config.ts   the switches (ASHBY_PROBE, R1_PROBE, RECORDING_PROBE, WORKER_ORCH_PROBE) and knobs;
 *   answer.ts   the RPC's question and the strict reading of its answer;
 *   gate.ts     one runtime's loops under the probe, and the fail-safe;
 *   beat.ts     the shared beat window;
 *   wiring.ts   which key wakes which loop;
 *   runner.ts   the `work-probe` loop;
 *   health.ts   the probe's and the gates' state for the staff health surface.
 */

import { createLogger } from '../logger.js';
import { createProbeGate, type ProbeGate, type ProbeGateLog, type ProbeWork } from './gate.js';
import { loadWorkProbeConfig, probeSwitch, type ProbeRuntime } from './config.js';
import type { WorkProbeAnswer, WorkProbeParams } from './answer.js';

export * from './config.js';
export * from './answer.js';
export * from './gate.js';
export * from './wiring.js';
export * from './runner.js';
export * from './beat.js';
export * from './health.js';
export * from './phone.js'; // M045 S5b

let defaultLogger: ReturnType<typeof createLogger> | null = null;

/** The production log sink: allowlisted fields only (a category, a loop or runtime name). */
export const workProbeLog: ProbeGateLog = (level, meta) => {
  defaultLogger ??= createLogger('work-probe');
  if (level === 'warn') defaultLogger.warn('unknown_event', meta);
  else defaultLogger.info('unknown_event', meta);
};

/**
 * A runtime's gate, from the environment: inert (every loop unchanged) unless the runtime's switch
 * is exactly `on`.
 */
export function probeGateFor(
  runtime: ProbeRuntime,
  opts: {
    loops: readonly string[];
    workOf: (answer: WorkProbeAnswer) => ProbeWork;
    params?: WorkProbeParams;
    queueNames?: readonly string[];
    busyOf?: (loopName: string) => boolean;
    beatLoops?: readonly string[];
    /** M045 S5b: see ProbeGateOptions.floorOutsideBeat (default false). */
    floorOutsideBeat?: boolean;
    source?: NodeJS.ProcessEnv;
    now?: () => number;
    log?: ProbeGateLog;
  },
): ProbeGate {
  const source = opts.source ?? process.env;
  const config = loadWorkProbeConfig(source);
  return createProbeGate({
    runtime,
    enabled: probeSwitch(runtime, source) === 'on',
    loops: opts.loops,
    workOf: opts.workOf,
    ...(opts.params ? { params: opts.params } : {}),
    ...(opts.queueNames ? { queueNames: opts.queueNames } : {}),
    ...(opts.busyOf ? { busyOf: opts.busyOf } : {}),
    ...(opts.beatLoops ? { beatLoops: opts.beatLoops } : {}),
    ...(opts.floorOutsideBeat ? { floorOutsideBeat: true } : {}), // M045 S5b
    safetyNetMs: config.safetyNetMs,
    probeMs: config.probeMs,
    ...(opts.now ? { now: opts.now } : {}),
    log: opts.log ?? workProbeLog,
  });
}
