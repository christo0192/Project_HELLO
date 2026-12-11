/**
 * lib/work-probe/health.ts: the probe's and its gates' state, for the staff health surface (M045 S4).
 *
 * Process-local, like the scheduler registries beside it: `index.ts` registers the probe it built;
 * the Ashby Mission Control health route reports it as `workProbe`. Modes, booleans, ages and counts
 * only: never an id, a queue payload or a row.
 */

import type { ProbeGateSnapshot } from './gate.js';
import type { WorkProbeHandle, WorkProbeSnapshot } from './runner.js';

export interface WorkProbeHealthView {
  /** Whether THIS process built a probe (a switch is on and a driven runtime exists). */
  registeredInThisProcess: boolean;
  probe: WorkProbeSnapshot | null;
  gates: ProbeGateSnapshot[];
}

let registered: WorkProbeHandle | null = null;

export function registerWorkProbe(probe: WorkProbeHandle | null): void {
  registered = probe;
}

export function clearWorkProbeRegistration(): void {
  registered = null;
}

export function snapshotWorkProbe(): WorkProbeHealthView {
  if (!registered) return { registeredInThisProcess: false, probe: null, gates: [] };
  return {
    registeredInThisProcess: true,
    probe: registered.snapshot(),
    gates: registered.gates.map((g) => g.snapshot()),
  };
}
