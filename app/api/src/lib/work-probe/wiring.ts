/**
 * lib/work-probe/wiring.ts: which probe key wakes which loop (M045 S4, design 1C).
 *
 * One function per runtime turns an answer into that runtime's per-loop work map (see ProbeWork in
 * gate.ts). Each loop's key is the copy of its own claim (migration 0192); the runtime's in-memory
 * gates that the claim does not see (a switch, the R1 settings row) are applied here, so a key the
 * loop would refuse does not wake it.
 *
 * S5b ADDS THE PHONE RUNTIME HERE: a `PHONE_PROBE_LOOPS` list and a `phoneProbeWork` reading the
 * `phone` group that the same slice adds to 0192 with a `create or replace` (plus 'phone' in
 * ProbeGroup and RUNTIME_GROUPS in answer.ts, and 'phone' in PROBE_RUNTIMES in config.ts).
 */

import type { WorkProbeAnswer } from './answer.js';
import { BEAT_WINDOW_MS, inBeatWindow } from './beat.js';
import type { ProbeWork, ProbeWorkValue } from './gate.js';

export { inBeatWindow };

/** The names of `served` that the probe reported claimable, sorted and joined; null when none. */
export function queueSignature(names: ReadonlySet<string>, served: readonly string[]): string | null {
  const hit = [...new Set(served)].filter((n) => names.has(n)).sort();
  return hit.length > 0 ? hit.join(',') : null;
}

/** A queue runner's work: its claimable served queues, and whether any got new work (fresh). */
export function queueWork(q: WorkProbeAnswer['queues'], served: readonly string[]): ProbeWorkValue {
  if (!q) return null;
  const sig = queueSignature(q.names, served);
  if (sig === null) return null;
  return { sig, fresh: served.some((n) => q.fresh.has(n)) };
}

// ── Ashby ──────────────────────────────────────────────────────────────────────────────────
/** The Ashby loops under ASHBY_PROBE. The reconcile is not: its work is in Ashby, not our database. */
export const ASHBY_PROBE_LOOPS = ['signal', 'questions', 'operation', 'reclaim', 'profile_sweep', 'ashby-progress'] as const;

export function ashbyProbeWork(opts: {
  signalQueues: readonly string[];
  questionQueues: readonly string[];
  /** The recommendation-tag lane's kill switch, read at each answer (the operation pass reads it per tick). */
  recommendationTags: () => boolean;
  phoneParsing: boolean;
  progressEnabled: boolean;
  progressLoop: string;
}): (answer: WorkProbeAnswer) => ProbeWork {
  return (a) => {
    const q = a.queues;
    const ashby = a.ashby;
    const ops = ashby?.opsDue;
    const lanes = ops
      ? [ops.inviteDelivery ? 'invite_delivery' : '', ops.scorecardWrite ? 'scorecard_write' : '',
        ops.recommendationTag && opts.recommendationTags() ? 'recommendation_tag' : ''].filter((x) => x !== '')
      : [];
    return new Map<string, ProbeWorkValue>([
      ['signal', queueWork(q, opts.signalQueues)],
      ['questions', queueWork(q, opts.questionQueues)],
      ['operation', lanes.length > 0 ? lanes.join(',') : null],
      ['reclaim', q?.expiredJobLeases ? 'expired_job_leases' : null],
      // null from the probe = not looked at on this probe (only the `full` one reads them): waits.
      ['profile_sweep', !opts.phoneParsing ? null : ashby?.profileDue === null ? false : ashby?.profileDue ? 'ashby_profile_due' : null],
      [opts.progressLoop, !opts.progressEnabled ? null : ashby?.progressDue === null ? false : ashby?.progressDue ? 'ashby_progress_due' : null],
    ]);
  };
}

// ── R1 ─────────────────────────────────────────────────────────────────────────────────────
/**
 * The R1 loops under R1_PROBE: r1-assessment, r1-status and r1-storage. NOT r1-sweep: one of the six
 * tasks of the `r1.sweep` job (aborting orphaned multipart uploads) lists the object store, which no
 * database read can see, so gating its enqueue would let an orphan wait longer than today.
 */
export const R1_PROBE_LOOPS = ['r1-assessment', 'r1-status', 'r1-storage'] as const;

export function r1ProbeWork(opts: {
  /** The scoring runner's queues (empty for the storage-only runtime). */
  assessmentQueues: readonly string[];
  /** The `r1-storage` loop's queues: the recording lane's, plus the Meet lane's when it is on. */
  storageQueues: readonly string[];
}): (answer: WorkProbeAnswer) => ProbeWork {
  return (a) => {
    const q = a.queues;
    const r1 = a.r1;
    // The status loop and the scoring claim both run only while r1_settings.enabled (runtime.ts).
    const enabled = r1?.enabled === true;
    const status = r1 !== undefined && enabled && (r1.pendingRejectsDue || r1.overrideCheckDue || r1.orphansDue)
      ? [r1.pendingRejectsDue ? 'pending_rejects' : '', r1.overrideCheckDue ? 'override_check' : '', r1.orphansDue ? 'orphans' : '']
          .filter((x) => x !== '').join(',')
      : null;
    return new Map<string, ProbeWorkValue>([
      ['r1-assessment', enabled ? queueWork(q, opts.assessmentQueues) : null],
      ['r1-status', status],
      ['r1-storage', queueWork(q, opts.storageQueues)],
    ]);
  };
}

// ── Recording ──────────────────────────────────────────────────────────────────────────────
export const RECORDING_PROBE_LOOPS = ['recording-finalize', 'recording-sweep', 'recording-reclaim', 'recording-reap'] as const;

/** How long after each shared beat (minutes 0, 15, 30, 45) the reap may run: one 2-minute log window. */
export const REAP_BEAT_WINDOW_MS = BEAT_WINDOW_MS;

/** Recording loops whose safety runs go on the beat (the reap deletes). */
export const RECORDING_BEAT_LOOPS = ['recording-reap'] as const;
/** R1 loops whose safety runs go on the beat (the status pass locks r1_settings FOR UPDATE). */
export const R1_BEAT_LOOPS = ['r1-status'] as const;

export function recordingProbeWork(opts: {
  finalizeQueue: string;
  now?: () => number;
}): (answer: WorkProbeAnswer) => ProbeWork {
  const clock = opts.now ?? Date.now;
  return (a) => {
    const q = a.queues;
    const rec = a.recording;
    // Retention (design 1D): old completed jobs are deleted only in the 2 minutes after a beat, so
    // the deletes share the beat's log window. Outside it, reported work waits (false), which is
    // neither a wake nor a "no".
    const reap: string | null | false = rec?.completedJobsToReap
      ? (inBeatWindow(clock()) ? 'completed_jobs_to_reap' : false)
      : null;
    return new Map<string, ProbeWorkValue>([
      ['recording-finalize', queueWork(q, [opts.finalizeQueue])],
      ['recording-sweep', rec?.sweepDue ? 'recording_sweep_due' : null],
      ['recording-reclaim', q?.expiredJobLeases ? 'expired_job_leases' : null],
      ['recording-reap', reap],
    ]);
  };
}

// ── Worker orchestration ───────────────────────────────────────────────────────────────────
/**
 * The worker-orchestration loop under WORKER_ORCH_PROBE: the prompt terminal release. NOT the
 * reaper: its orphan sweep asks Fly which machines are running, which no database read can see, so
 * gating it would let a leaked machine run longer than today.
 */
export const WORKER_ORCH_PROBE_LOOPS = ['worker-orchestration-terminal-release'] as const;

export function workerOrchProbeWork(opts: { apps: readonly string[] }): (answer: WorkProbeAnswer) => ProbeWork {
  return (a) => {
    const w = a.worker;
    return new Map<string, string | null>([
      ['worker-orchestration-terminal-release', w ? queueSignature(w.terminalLeases, opts.apps) : null],
    ]);
  };
}
