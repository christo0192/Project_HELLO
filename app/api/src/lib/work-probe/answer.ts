/**
 * lib/work-probe/answer.ts: the probe's question and the strict reading of its answer (M045 S4).
 *
 * The answer of `screening_v2.work_probe` (migration 0192) is read strictly: a key of a group this
 * process asked for that is missing or of the wrong type makes the WHOLE answer unreadable, and an
 * unreadable answer counts as a probe error (fail-safe 1). A partial answer is never half-used.
 *
 * Groups: the API asks only for the groups of the runtimes whose switch is on, so a runtime that is
 * not driven costs the database nothing. The reserved keys (`facts_dirty`, `impact_dirty`) are not
 * read here. The `phone` group (M045 S5b, 0193) is read by phone.ts.
 */

import type { ProbeRuntime } from './config.js';
// M045 S5b: the phone group (0193), read in its own module.
import { parsePhoneProbeAnswer, type PhoneProbeAnswer, type PhoneProbeParams } from './phone.js';

export const WORK_PROBE_VERSION = 1;

/** The key groups of the probe, as the SQL names them. */
export type ProbeGroup = 'queues' | 'ashby' | 'r1' | 'recording' | 'worker'
  | 'phone'; // M045 S5b (0193)

/** The groups each runtime needs. */
export const RUNTIME_GROUPS: Readonly<Record<ProbeRuntime, readonly ProbeGroup[]>> = Object.freeze({
  ashby: ['queues', 'ashby'],
  r1: ['queues', 'r1'],
  recording: ['queues', 'recording'],
  worker_orch: ['worker'],
  // M045 S5b: the phone-dial runner's queues, and the phone keys (0193).
  phone: ['queues', 'phone'],
});

export interface WorkProbeAnswer {
  /** Present when the `queues` group was asked for. */
  queues?: {
    names: ReadonlySet<string>;
    nextJobAt: string | null;
    expiredJobLeases: boolean;
  };
  ashby?: {
    opsDue: { inviteDelivery: boolean; scorecardWrite: boolean; recommendationTag: boolean };
    profileDue: boolean;
    progressDue: boolean;
  };
  r1?: {
    enabled: boolean;
    pendingRejectsDue: boolean;
    overrideCheckDue: boolean;
    orphansDue: boolean;
  };
  recording?: {
    sweepDue: boolean;
    completedJobsToReap: boolean;
  };
  worker?: {
    terminalLeases: ReadonlySet<string>;
    reapable: ReadonlySet<string>;
  };
  /** M045 S5b: present when the `phone` group was asked for (0193). */
  phone?: PhoneProbeAnswer;
}

/** The knobs the probe needs from the configs of the claims it stands for (see 0192). */
export interface WorkProbeParams extends PhoneProbeParams { // M045 S5b: the phone knobs (0193)
  reap_older_than_seconds?: number;
  recording_grace_seconds?: number;
  recording_max_age_seconds?: number;
  worker_reaper_grace_seconds?: number;
}

export function probeRequestBody(groups: readonly ProbeGroup[], params: WorkProbeParams): { p_params: Record<string, unknown> } {
  const clean: Record<string, unknown> = { groups: [...new Set(groups)].sort() };
  for (const [k, v] of Object.entries(params)) {
    if (typeof v === 'number' && Number.isFinite(v)) clean[k] = Math.trunc(v);
  }
  return { p_params: clean };
}

const isObj = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v);
const bool = (v: unknown): boolean | null => (typeof v === 'boolean' ? v : null);
const names = (v: unknown): ReadonlySet<string> | null =>
  Array.isArray(v) && v.every((x) => typeof x === 'string') ? new Set(v as string[]) : null;

/**
 * Read an answer, or null when it is unreadable or partial for the groups asked. Never throws.
 */
export function parseWorkProbeAnswer(raw: unknown, groups: readonly ProbeGroup[]): WorkProbeAnswer | null {
  try {
    if (!isObj(raw) || raw.v !== WORK_PROBE_VERSION) return null;
    const out: WorkProbeAnswer = {};
    const asked = new Set(groups);
    if (asked.has('queues')) {
      const n = names(raw.queues);
      const exp = bool(raw.expired_job_leases);
      const next = raw.next_job_at;
      if (n === null || exp === null || !(next === null || typeof next === 'string')) return null;
      out.queues = { names: n, nextJobAt: next, expiredJobLeases: exp };
    }
    if (asked.has('ashby')) {
      const ops = raw.ashby_ops_due;
      if (!isObj(ops)) return null;
      const invite = bool(ops.invite_delivery);
      const score = bool(ops.scorecard_write);
      const tag = bool(ops.recommendation_tag);
      const profile = bool(raw.ashby_profile_due);
      const progress = bool(raw.ashby_progress_due);
      if (invite === null || score === null || tag === null || profile === null || progress === null) return null;
      out.ashby = {
        opsDue: { inviteDelivery: invite, scorecardWrite: score, recommendationTag: tag },
        profileDue: profile,
        progressDue: progress,
      };
    }
    if (asked.has('r1')) {
      const r1 = raw.r1;
      if (!isObj(r1)) return null;
      const enabled = bool(r1.enabled);
      const pending = bool(r1.pending_rejects_due);
      const override = bool(r1.override_check_due);
      const orphans = bool(r1.orphans_due);
      if (enabled === null || pending === null || override === null || orphans === null) return null;
      out.r1 = { enabled, pendingRejectsDue: pending, overrideCheckDue: override, orphansDue: orphans };
    }
    if (asked.has('recording')) {
      const sweep = bool(raw.recording_sweep_due);
      const reap = bool(raw.completed_jobs_to_reap);
      if (sweep === null || reap === null) return null;
      out.recording = { sweepDue: sweep, completedJobsToReap: reap };
    }
    if (asked.has('worker')) {
      const term = names(raw.worker_terminal_leases);
      const reap = names(raw.worker_reapable);
      if (term === null || reap === null) return null;
      out.worker = { terminalLeases: term, reapable: reap };
    }
    // M045 S5b: the phone keys (0193), read as strictly as every other group.
    if (asked.has('phone')) {
      const phone = parsePhoneProbeAnswer(raw.phone);
      if (phone === null) return null;
      out.phone = phone;
    }
    return out;
  } catch {
    return null;
  }
}
