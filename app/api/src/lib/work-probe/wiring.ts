/**
 * lib/work-probe/wiring.ts: which probe key wakes which loop (M045 S4, design 1C).
 *
 * One function per runtime turns an answer into that runtime's per-loop work map (see ProbeWork in
 * gate.ts). Each loop's key is the copy of its own claim (migration 0192); the runtime's in-memory
 * gates that the claim does not see (a switch, the R1 settings row) are applied here, so a key the
 * loop would refuse does not wake it.
 *
 * The phone runtime (M045 S5b): `PHONE_PROBE_LOOPS` and `phoneProbeWork`, reading the `phone` group
 * that migration 0193 fills (parsed by phone.ts).
 */

import type { WorkProbeAnswer } from './answer.js';
import { BEAT_WINDOW_MS, inBeatWindow } from './beat.js';
import type { ProbeWork, ProbeWorkValue } from './gate.js';
// M045 S5b: the phone sweeps' names (0193).
import { PHONE_PROBE_SWEEPS, type PhoneProbeAnswer, type PhoneProbeSweep } from './phone.js';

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
/**
 * The Ashby loops under ASHBY_PROBE. The reconcile is not: its work is in Ashby, not our database.
 * Nor is the TA feedback loop (0205, `ashby-ta-feedback`): the new feedback it copies is written in
 * Ashby, the probe reads none of its state, and it reads nothing while ASHBY_TA_FEEDBACK_ENABLED is off.
 */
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

/**
 * Structured Lexy bots (design v3 section 4): the question-preparation runner `r1-structured`, governed
 * only while its lane exists (R1_STRUCTURED_INTERVIEWS on at start-up), keyed on its queue
 * (`r1.structured.prepare`). NOT the tie sweep `r1-structured-sweep`: the rounds it ties are not work
 * the probe reads (as r1-sweep), so it keeps its own 2-minute cadence while the switch is on.
 */
export const R1_STRUCTURED_PROBE_LOOPS = ['r1-structured'] as const;

export function r1ProbeWork(opts: {
  /** The scoring runner's queues (empty for the storage-only runtime). */
  assessmentQueues: readonly string[];
  /** The `r1-storage` loop's queues: the recording lane's, plus the Meet lane's when it is on. */
  storageQueues: readonly string[];
  /** The `r1-structured` loop's queue (structured Lexy bots); absent or empty while that lane is off. */
  structuredQueues?: readonly string[];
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
      // Not tied to r1_settings.enabled: the preparation runner claims while its own switch is on.
      ['r1-structured', queueWork(q, opts.structuredQueues ?? [])],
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

// ── Phone (M045 S5b) ───────────────────────────────────────────────────────────────────────
/**
 * The phone loops under PHONE_PROBE: every loop of the phone runtime. The due pass still reads the
 * halt itself (fail closed) and admission still decides every offer; the probe only says when a
 * loop has something to look at.
 */
export const PHONE_PROBE_LOOPS = [
  'phone-dial', 'phone-due', 'phone-reclaim', 'phone-maintain', 'phone-dayroll', 'phone-sameday',
  'phone-orphansess', 'phone-stranded', 'phone-recstrand', 'phone-partial-finalize', 'phone-reconcile',
] as const;

/**
 * The phone loops whose SAFETY runs (and the safety floor) go on the shared beat: the seven that
 * claim a sweep lease (claim_phone_sweep, a write) as the first act of every run, so an idle safety
 * run would write; on the beat those writes share one 2-minute log window. NOT on the beat: the due
 * pass (reads only until it offers a row), the dial queue (claim_job writes only on a hit), the lease
 * reclaim and the appointment expiry (both write only rows they change): their safety runs are free
 * of writes, and the due pass's and the reclaim's are correctness backstops that should not wait for
 * a beat.
 */
export const PHONE_BEAT_LOOPS = [
  'phone-dayroll', 'phone-sameday', 'phone-orphansess', 'phone-stranded', 'phone-recstrand',
  'phone-partial-finalize', 'phone-reconcile',
] as const;

/**
 * The due pass's own halt decision (due-loop.ts), read from the probe's copy of the switch: it runs
 * when the lane is not halted and no test gate is active, or when a test gate is active under an
 * operator pause. Anything else it answers `halted` without reading a row.
 */
export function phoneLaneRuns(p: Pick<PhoneProbeAnswer, 'controlPresent' | 'halted' | 'haltReason' | 'testGate'>): boolean {
  return (p.controlPresent && !p.halted && !p.testGate)
    || (p.testGate && p.controlPresent && p.halted && p.haltReason === 'operator_pause');
}

/** Which sweep key (0193) wakes which phone sweep loop. */
export const PHONE_SWEEP_LOOPS: Readonly<Record<PhoneProbeSweep, string>> = Object.freeze({
  dayroll: 'phone-dayroll',
  sameday: 'phone-sameday',
  orphansess: 'phone-orphansess',
  stranded: 'phone-stranded',
  recstrand: 'phone-recstrand',
  partialfin: 'phone-partial-finalize',
});

/**
 * The phone runtime's reading of an answer.
 *
 *   phone-due        work only when the due pass could act now, read exactly as the pass reads it:
 *                    the IST window open (checked here, in memory, with the pass's own predicate:
 *                    outside it the work WAITS, so no pass runs all night), the lane running as
 *                    the pass decides it (control present and not halted with no test gate, or a
 *                    test gate under an operator pause), and a due row (`due_exists`). The
 *                    signature carries the answer's sequence number (and is fresh): a pass woken
 *                    for a row it then cannot offer is never held back by the over-report
 *                    cool-down, so a row that becomes due is seen at the next answer whatever came
 *                    before (the due pass's latency is a correctness bound, and an over-reporting
 *                    answer costs at most one pass per probe interval, no more often than today's
 *                    7.5 to 15 s).
 *   phone-reclaim    `expired_attempt_leases`, with the same per-answer signature (the fleet-slot
 *                    bound must not wait on a cool-down).
 *   phone-dial       the runner's queues that hold a claimable job (new work in one: at once).
 *   phone-maintain   `appointments_overdue`.
 *   the six sweeps   their own key: a sweep claims its lease only when it is woken (probe-then-claim).
 *   phone-reconcile  `live_attempts`, and only while the reconcile is configured to run at all.
 */
export function phoneProbeWork(opts: {
  /** The phone-dial runner's queues (phone.dial, phone.assessment). */
  queues: readonly string[];
  /** The due pass's own IST window predicate (phone-screening's istWindowOpen). */
  windowOpen: (at: Date) => boolean;
  /** False when the reconcile sweep is disabled (it would answer `disabled` and read nothing). */
  reconcileActive: boolean;
  now?: () => number;
}): (answer: WorkProbeAnswer) => ProbeWork {
  const clock = opts.now ?? Date.now;
  // The due and reclaim signatures carry the answer's sequence number, so two answers never share
  // one and the over-report cool-down (which holds back the SAME report) can never hold them back.
  let seq = 0;
  return (a) => {
    const nowMs = clock();
    seq += 1;
    const p = a.phone;
    const q = a.queues;
    const work = new Map<string, ProbeWorkValue>();
    work.set('phone-dial', queueWork(q, opts.queues));
    if (p === undefined) {
      for (const name of PHONE_PROBE_LOOPS) if (name !== 'phone-dial') work.set(name, null);
      return work;
    }
    // The due pass's own halt decision (due-loop.ts): it runs when the lane is not halted and no
    // gate is active, or when a test gate is active under an operator pause. Anything else it
    // answers `halted` without reading a row, so it is not woken for it (the halt is still read by
    // the pass itself, fail closed: this only decides whether to look).
    const laneRuns = phoneLaneRuns(p);
    let due: ProbeWorkValue;
    if (!opts.windowOpen(new Date(nowMs))) due = false; // waits for the window: never a wasted pass at night
    else if (!laneRuns || !p.dueExists) due = null;
    else due = { sig: `due.${seq}`, fresh: true };
    work.set('phone-due', due);
    work.set('phone-reclaim', p.expiredAttemptLeases ? { sig: `expired_attempt_leases.${seq}`, fresh: true } : null);
    work.set('phone-maintain', p.appointmentsOverdue ? 'appointments_overdue' : null);
    for (const sweep of PHONE_PROBE_SWEEPS) {
      // null = not looked at on this probe (the stranded heal scan waits for the `full` probe): waits.
      const v = p.sweeps[sweep];
      work.set(PHONE_SWEEP_LOOPS[sweep], v === null ? false : v ? sweep : null);
    }
    work.set('phone-reconcile', opts.reconcileActive && p.liveAttempts ? 'live_attempts' : null);
    return work;
  };
}
