/**
 * The after-call pass on the API side (M044 A4; design 1.8, ADDENDUM A2, contracts 3.3 and 4.4, rulings
 * R14 to R16): which post-call flags are accepted, and how they are reconciled with the live ones.
 *
 * A TEMPORARY TESTING AID. The pass runs only while `R1_MEET_INTEGRITY_POSTCALL` is on and the booking's
 * effective integrity mode is not off; nothing else depends on it (the Integrity tab reads correctly
 * with it off: every flag then reads `live`, post_call_status `none`).
 *
 * ACCEPTANCE (ruling R15). A flag with `origin: "post_call"` is accepted only with the `job_id` of a
 * REGISTERED post-call job that is still RUNNING, of the same booking; anything else is 409
 * `unknown_job` (R14: the watcher stops that job). Post-call flags never trigger Lexy (`lexy: "none"`).
 *
 * RECONCILIATION (design 1.8). The same rule, overlapping or within 10 s, is one episode:
 *   - it matches a live flag: that flag gets the detection as its `post_call_detection_id` (once) and
 *     `post_call_status = confirmed`; every OTHER live flag of the episode is marked `confirmed` too
 *     (status only: a detection links one flag); the answer names the linked flag;
 *   - it matches a post-call flag already stored (an earlier try of the pass): the same flag answers;
 *   - nothing matches: a new flag with origin `post_call` (no epoch, the booking's mode).
 * When the job ends `done`: every live flag still without a match becomes `not_confirmed` when it lies
 * inside the pass's coverage, else `not_covered` (A0 P6: a speech-gated video rule is covered only
 * when the pass also had audio); events-made rules (participant_joined,
 * candidate_unclear) are never re-detected and become `not_covered`. When every try failed: the
 * pending flags become `not_covered`. Ruling R16: the staff read maps pending and not_covered to none.
 *
 * Only the narrow updates 0173's flag trigger allows are used (link once, status forward). No flag,
 * reconciliation or coverage changes a status, a score or a verdict.
 */
import type { R1IntegrityRuleId } from './rules.js';
import type { R1IntegrityJob, R1IntegrityJobsStore, R1IntegrityReconcileFlag } from './jobs-store.js';
import type { R1IntegrityBooking, R1IntegrityFlag, R1IntegrityNewFlag, R1IntegrityStore } from './store.js';

/** Design 1.8: within this many ms of each other is one episode. */
export const R1_POSTCALL_MATCH_SLACK_MS = 10_000;

/** Rules the pass re-detects from the stored video (run only when the video was given). */
export const R1_POSTCALL_VIDEO_RULES: ReadonlySet<R1IntegrityRuleId> = new Set([
  'face_absent', 'faces_multiple', 'still_face_in_view', 'head_turned_while_speaking', 'eyes_away_while_speaking',
  'speech_without_lip_movement', 'face_mismatch', 'identity_after_rejoin',
]);
/**
 * A0 P6: the video rules that only fire while the candidate speaks. The pass needs the worker's audio
 * to find speech, so without audio it could not have re-detected them: covered only when the video
 * covers the window AND the pass had audio (`audioS > 0`); else `not_covered`, never `not_confirmed`.
 */
export const R1_POSTCALL_SPEECH_GATED_RULES: ReadonlySet<R1IntegrityRuleId> = new Set([
  'speech_without_lip_movement', 'head_turned_while_speaking', 'eyes_away_while_speaking',
]);
/** Rules the pass re-detects from the worker's audio alone. */
export const R1_POSTCALL_AUDIO_RULES: ReadonlySet<R1IntegrityRuleId> = new Set(['voice_mismatch', 'other_participant_speech']);

export interface R1PostCallFlagInput {
  readonly jobId: string;
  readonly detectionId: string;
  readonly ruleId: R1IntegrityRuleId;
  readonly ruleVersion: string;
  readonly engine: string;
  readonly participantRole: 'candidate' | 'other' | 'host' | 'provisional';
  readonly participantId: number | null;
  readonly startedAt: string;
  readonly endedAt: string | null;
  readonly measured: Readonly<Record<string, unknown>>;
  readonly thresholds: Readonly<Record<string, unknown>>;
  readonly vlmVerdict: Readonly<Record<string, unknown>> | null;
}

export type R1PostCallFlagAnswer =
  | {
      readonly status: 'ok';
      readonly flagId: string;
      readonly flag8: string;
      /**
       * Contracts v1.8 R36: `false` only when the detection was folded into a flag WITHOUT being recorded
       * on it (the `live[0]` fallback, or an earlier post-call flag of the same episode): its stills would
       * overwrite the recorded detection's evidence, so the watcher sends none. Absent everywhere else.
       */
      readonly stills?: false;
    }
  | { readonly status: 'unknown_job' | 'erased' | 'detection_conflict' };

/** The window of a flag or detection: an open one is its start. */
function windowOf(startedAt: string, endedAt: string | null): { start: number; end: number } {
  const start = Date.parse(startedAt);
  const end = endedAt === null ? start : Date.parse(endedAt);
  return { start, end: Number.isFinite(end) && end >= start ? end : start };
}

/** Overlapping or within the slack: one episode. */
export function r1PostCallSameEpisode(a: { start: number; end: number }, b: { start: number; end: number }): boolean {
  return a.start <= b.end + R1_POSTCALL_MATCH_SLACK_MS && b.start <= a.end + R1_POSTCALL_MATCH_SLACK_MS;
}

/** How much two windows overlap (negative: the gap), for picking the best live match. */
function overlapMs(a: { start: number; end: number }, b: { start: number; end: number }): number {
  return Math.min(a.end, b.end) - Math.max(a.start, b.start);
}

/**
 * Accept and reconcile one post-call flag (see the header). `booking` and `mode` are the route's: the
 * booking exists and its effective mode is not off.
 */
export async function acceptR1PostCallFlag(
  deps: { readonly jobs: R1IntegrityJobsStore; readonly store: R1IntegrityStore },
  input: { readonly booking: R1IntegrityBooking; readonly mode: 'observe' | 'on'; readonly flag: R1PostCallFlagInput },
): Promise<R1PostCallFlagAnswer> {
  const { booking, mode, flag } = input;
  const job = await deps.jobs.get(flag.jobId);
  if (job === null || job.kind !== 'post_call' || job.status !== 'running' || job.bookingId !== booking.id) {
    return { status: 'unknown_job' };
  }
  const flags = await deps.jobs.sessionFlags(job.sessionId);
  // Idempotent: the same detection again answers what the first one did.
  const seen = flags.find((row) => row.postCallDetectionId === flag.detectionId || (row.origin === 'post_call' && row.detectionId === flag.detectionId));
  if (seen !== undefined) return { status: 'ok', flagId: seen.id, flag8: seen.flag8 };
  if (flags.some((row) => row.detectionId === flag.detectionId)) return { status: 'detection_conflict' };

  const detection = windowOf(flag.startedAt, flag.endedAt);
  const sameRule = flags.filter((row) => row.ruleId === flag.ruleId && r1PostCallSameEpisode(detection, windowOf(row.startedAt, row.endedAt)));
  const live = sameRule.filter((row) => row.origin === 'live')
    .sort((a, b) => overlapMs(detection, windowOf(b.startedAt, b.endedAt)) - overlapMs(detection, windowOf(a.startedAt, a.endedAt))
      || Date.parse(a.startedAt) - Date.parse(b.startedAt));
  if (live.length > 0) {
    let linked: R1IntegrityReconcileFlag | null = null;
    for (const row of live) {
      if (row.postCallDetectionId === null && await deps.jobs.linkPostCall(row.id, flag.detectionId)) {
        linked = row;
        break;
      }
    }
    for (const row of live) {
      if (row !== linked) await deps.jobs.setPostCallStatus(row.id, ['none', 'pending'], 'confirmed');
    }
    if (linked !== null) return { status: 'ok', flagId: linked.id, flag8: linked.flag8 };
    // A re-sent copy of this detection (the watcher retries after its timeout while the first copy is
    // still running) may have read the flags before that copy linked it: the link then fails here
    // although the detection IS recorded. Read again; a recorded detection answers its flag with no
    // `stills` field, so its stills are not dropped.
    const recorded = (await deps.jobs.sessionFlags(job.sessionId))
      .find((row) => row.postCallDetectionId === flag.detectionId || (row.origin === 'post_call' && row.detectionId === flag.detectionId));
    if (recorded !== undefined) return { status: 'ok', flagId: recorded.id, flag8: recorded.flag8 };
    // R36: every matching live flag already carries another detection of the job; this one is not recorded
    const fallback = live[0]!;
    return { status: 'ok', flagId: fallback.id, flag8: fallback.flag8, stills: false };
  }
  const earlier = sameRule.find((row) => row.origin === 'post_call');
  // R36: the episode's post-call flag already exists with its own detection; this one is not recorded.
  // No re-read is needed here: a re-sent copy whose first copy inserted the episode's flag read no
  // `earlier` row and reaches insertFlag, which is idempotent on the detection id (no `stills` field).
  if (earlier !== undefined) return { status: 'ok', flagId: earlier.id, flag8: earlier.flag8, stills: false };

  const row: R1IntegrityNewFlag = {
    sessionId: job.sessionId,
    roundId: job.roundId,
    bookingId: booking.id,
    origin: 'post_call',
    detectionId: flag.detectionId,
    epoch: null,
    ruleId: flag.ruleId,
    ruleVersion: flag.ruleVersion,
    engine: flag.engine,
    participantRole: flag.participantRole,
    participantId: flag.participantId,
    mode,
    startedAt: flag.startedAt,
    endedAt: flag.endedAt,
    measured: flag.measured,
    thresholds: flag.thresholds,
    vlmVerdict: flag.vlmVerdict,
  };
  const stored = await deps.store.insertFlag(row);
  if (!('flag' in stored)) return { status: stored.status === 'erased' ? 'erased' : 'unknown_job' };
  const made: R1IntegrityFlag = stored.flag;
  if (made.origin !== 'post_call' || made.sessionId !== job.sessionId) return { status: 'detection_conflict' };
  return { status: 'ok', flagId: made.id, flag8: made.flag8 };
}

/** At a job's start: every live flag of the attempt not yet reconciled reads `pending`. */
export async function markR1PostCallPending(jobs: R1IntegrityJobsStore, sessionId: string): Promise<void> {
  for (const row of await jobs.sessionFlags(sessionId)) {
    if (row.origin === 'live' && row.postCallStatus === 'none') await jobs.setPostCallStatus(row.id, ['none'], 'pending');
  }
}

/**
 * When the pass is over. `done`: the live flags still unmatched become `not_confirmed` inside the
 * coverage (the covered seconds counted from the reference start), else `not_covered`. `failed` (every
 * try): `not_covered`. Coverage is counted from the stored video's t=0 (Recall's recording start) for
 * the video rules and from the worker audio's t=0 for the audio rules.
 */
export async function finalizeR1PostCallCoverage(
  jobs: R1IntegrityJobsStore,
  job: Pick<R1IntegrityJob, 'sessionId' | 'withVideo'>,
  outcome:
    | { readonly done: false }
    | {
        readonly done: true;
        readonly videoS: number;
        readonly audioS: number;
        /** The stored video's t=0 (Recall's recording start), or null. */
        readonly videoStartMs: number | null;
        /** The worker audio's t=0, or null. */
        readonly audioStartMs: number | null;
      },
): Promise<{ notConfirmed: number; notCovered: number }> {
  const counts = { notConfirmed: 0, notCovered: 0 };
  for (const row of await jobs.sessionFlags(job.sessionId)) {
    if (row.origin !== 'live' || (row.postCallStatus !== 'none' && row.postCallStatus !== 'pending')) continue;
    let covered = false;
    if (outcome.done) {
      const video = R1_POSTCALL_VIDEO_RULES.has(row.ruleId) && job.withVideo;
      const audio = R1_POSTCALL_AUDIO_RULES.has(row.ruleId);
      const seconds = video ? outcome.videoS : audio ? outcome.audioS : 0;
      const reference = video ? outcome.videoStartMs : audio ? outcome.audioStartMs : null;
      const window = windowOf(row.startedAt, row.endedAt);
      covered = seconds > 0 && reference !== null && window.start >= reference && window.end - reference <= seconds * 1000;
      if (video && R1_POSTCALL_SPEECH_GATED_RULES.has(row.ruleId) && !(outcome.audioS > 0)) covered = false;
    }
    const to = covered ? 'not_confirmed' : 'not_covered';
    if (await jobs.setPostCallStatus(row.id, ['none', 'pending'], to)) {
      if (covered) counts.notConfirmed += 1; else counts.notCovered += 1;
    }
  }
  return counts;
}
