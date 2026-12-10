/**
 * The staff side of the integrity watcher (M044 S03; contracts 9.1 to 9.3 with rulings R5, R10 and
 * R16): the read behind `GET /api/interview-rounds/:id/integrity`, the evidence still behind
 * `GET …/integrity/flags/:flagId/frames/:n`, and the decision behind `POST …/flags/:flagId/review`.
 * The routes are routes/r1-integrity-staff.ts; the database port is staff-store.ts.
 *
 * WHO. The rule of the R1 review read (lib/r1/review.ts, recording/access.ts): admin and viewer any
 * candidate, an interviewer only a candidate they own, an inactive user nobody. A round the caller
 * cannot read is answered as absent (404, contracts 9.1), never as "forbidden". `can_review` (and the
 * review write) is admin, or the interviewer who owns the candidate; never a viewer. Shared viewers
 * never reach these routes (not on lib/shared-viewer-routes.ts's allow-list).
 *
 * THE SWITCH. While `R1_MEET_INTEGRITY` is off (unset, `off`, malformed) nothing of integrity is read:
 * the read answers the round with no attempts (the review page then draws no tab), the still and the
 * review answer 404.
 *
 * WHAT IS SHOWN (contracts 9.1, field names and value sets exactly):
 *  - attempts in the order they started, each only when it has integrity data (a watcher report, a
 *    flag a reviewer may see, or an intervention); an attempt whose consent was withdrawn or declined
 *    is left out whole (the erase rule's own test, as the review page hides its transcript);
 *  - `health` (ruling R3): null when the watcher never reported for the attempt; else the latest
 *    report's status, counters summed across socket epochs where they are counts, the latest value
 *    where they are a level, the post-call state ({@link R1IntegrityPostCall}), the stored video's
 *    height and the pre-wake (the API's own record of the bot, 0174, else the watcher's report);
 *  - flags of rules whose setting `visible_to_reviewers` is true (a hidden rule's flags are left out,
 *    its interventions still count for `integrity_turn_indexes`, ruling R10), oldest first:
 *    `origin` live | post_call | both (a live flag the post-call pass confirmed), `post_call_status`
 *    confirmed | not_confirmed | none (R16: pending and not_covered read none), `offset_ms` placed on
 *    the recording the Recording tab plays exactly as the review page places a transcript turn
 *    (`started_at_ms` of the Meet video when it is ready, else of the audio recording; with no stored
 *    start but a playable recording, from the call's first timed turn, `offset_estimated` true; with
 *    nothing playable, null), `phase` from the transcript turn at the flag's start (R5) and `excluded`
 *    for a head, eye or lip flag inside the transition phase, `calibrating` from the rule's setting,
 *    the intervention the worker reported (with the watcher's after-check) and the latest decision;
 *  - `integrity_turn_indexes` (R10): every intervention line and held reply of the attempt, ascending.
 *
 * Nothing here writes or reads a status, a score or a verdict; a decision is a note for people.
 */
import type { R1RecordingRow } from '../../recording/service.js';
import { summarizeRecording, withMeetVideo } from '../../recording/summary.js';
import { resolveR1IntegrityRules, type R1IntegrityRules } from './rules.js';
import { r1IntegrityPostcallSwitch, r1IntegritySwitch } from './switch.js';

export interface R1IntegrityStaffActor {
  readonly id: string;
  readonly appRole: 'admin' | 'interviewer' | 'viewer';
  readonly active: boolean;
}

// ── The port ───────────────────────────────────────────────────────────────

export interface R1IntegrityStaffFlagRow {
  readonly id: string;
  readonly sessionId: string;
  readonly roundId: string;
  readonly origin: string;
  readonly detectionId: string;
  readonly ruleId: string;
  readonly engine: string;
  readonly participantRole: string;
  readonly startedAt: string;
  readonly endedAt: string | null;
  readonly measured: unknown;
  readonly thresholds: unknown;
  readonly postCallDetectionId: string | null;
  readonly postCallStatus: string;
  readonly evidenceMask: number;
  readonly evidenceFrames: number;
}

export interface R1IntegrityStaffInterventionRow {
  readonly sessionId: string;
  readonly flagId: string;
  readonly outcome: string | null;
  readonly lineTurnIndex: number | null;
  readonly replyTurnIndexes: readonly number[] | null;
  readonly spokenAt: string | null;
  readonly neutralAnswerUsed: boolean | null;
  readonly afterCheck: string | null;
  readonly livenessResponse: string | null;
}

export interface R1IntegrityStaffReviewRow {
  readonly id: string;
  readonly flagId: string;
  readonly decision: 'no_concern' | 'concern' | 'unclear';
  readonly note: string;
  readonly reviewedBy: string;
  readonly createdAt: string;
}

export interface R1IntegrityStaffHealthRow {
  readonly bookingId: string | null;
  readonly epoch: number;
  readonly sessionId: string;
  readonly status: string;
  readonly fields: Readonly<Record<string, number | string | null>>;
  readonly firstAt: string;
  readonly updatedAt: string;
}

export interface R1IntegrityStaffMeetVideo {
  readonly sessionId: string;
  readonly status: string;
  readonly recordingStartedAt: string | null;
  readonly durationMs: number | null;
  readonly height: number | null;
}

export interface R1IntegrityStaffTurn {
  readonly turnIndex: number;
  readonly startedAtMs: number | null;
  readonly phase: string | null;
}

export interface R1IntegrityStaffBot {
  readonly bookingId: string;
  readonly prewake: string;
  readonly createdAt: string;
}

/** The attempt's recording row as the still route needs it. */
export interface R1IntegrityStaffRecording {
  readonly status: string;
  readonly deleteRequested: boolean;
  readonly bucket: string;
  readonly prefix: string;
}

/** A recording row with the columns a summary reads (recording/summary.ts `SUMMARY_COLUMNS`). */
export type R1IntegrityStaffRecordingSummaryRow = NonNullable<Parameters<typeof summarizeRecording>[0]> & Pick<R1RecordingRow, 'session_id'>;

/** Every read and the one write of the staff routes. Any failure throws (the route answers 503). */
export interface R1IntegrityStaffStore {
  round(roundId: string): Promise<{ readonly id: string; readonly candidateId: string } | null>;
  /** The candidate's owner, or null when the candidate is gone. */
  candidateOwner(candidateId: string): Promise<{ readonly ownerId: string | null } | null>;
  /** The round's attempts in the order they started. */
  attempts(roundId: string): Promise<readonly { readonly sessionId: string; readonly createdAt: string }[]>;
  sessions(roundId: string): Promise<readonly { readonly id: string; readonly startedAt: string | null; readonly endedAt: string | null }[]>;
  recordings(roundId: string): Promise<readonly R1IntegrityStaffRecordingSummaryRow[]>;
  meetVideos(roundId: string): Promise<readonly R1IntegrityStaffMeetVideo[]>;
  /** The round's latest consent withdrawal or decline (epoch ms), or undefined. */
  withdrawalCutoff(roundId: string): Promise<number | undefined>;
  flags(roundId: string): Promise<readonly R1IntegrityStaffFlagRow[]>;
  interventions(roundId: string): Promise<readonly R1IntegrityStaffInterventionRow[]>;
  reviews(roundId: string): Promise<readonly R1IntegrityStaffReviewRow[]>;
  health(sessionIds: readonly string[]): Promise<readonly R1IntegrityStaffHealthRow[]>;
  bots(bookingIds: readonly string[]): Promise<readonly R1IntegrityStaffBot[]>;
  turns(sessionId: string): Promise<readonly R1IntegrityStaffTurn[]>;
  storedRules(): Promise<unknown>;
  flag(flagId: string): Promise<R1IntegrityStaffFlagRow | null>;
  recording(sessionId: string): Promise<R1IntegrityStaffRecording | null>;
  /** Append one decision (0173: append-only). `erased` when the attempt's recording is erased. */
  insertReview(input: {
    readonly flagId: string;
    readonly sessionId: string;
    readonly roundId: string;
    readonly decision: 'no_concern' | 'concern' | 'unclear';
    readonly note: string;
    readonly reviewedBy: string;
  }): Promise<{ readonly createdAt: string } | 'erased'>;
}

// ── Vocabulary ─────────────────────────────────────────────────────────────

export const R1_INTEGRITY_DECISIONS = Object.freeze(['no_concern', 'concern', 'unclear'] as const);
export type R1IntegrityDecision = (typeof R1_INTEGRITY_DECISIONS)[number];
export const R1_INTEGRITY_NOTE_MAX = 1000;
/** A signed still lives this long (contracts 9.2). */
export const R1_INTEGRITY_FRAME_TTL_SEC = 300;
/** The rules the transition phase excludes (ruling R5): head, eyes, lips. */
const PHASE_EXCLUDED_RULES: ReadonlySet<string> = new Set([
  'head_turned_while_speaking',
  'eyes_away_while_speaking',
  'speech_without_lip_movement',
]);
const TRANSITION_PHASE = 'transition';

/** The post-call pass as the staff read shows it (contracts 9.1 `post_call`). */
export type R1IntegrityPostCall = 'verified' | 'pending' | 'failed' | 'off';

/**
 * The post-call state of one attempt. SEAM for the post-call lane (task A4): with its job registry it
 * answers `verified` or `failed` from the attempt's post-call job and its covered seconds; without one
 * (this slice) a pass that is switched on reads `pending`, and off reads `off` (design ADDENDUM A2: the
 * tab reads correctly with the pass off, flags marked live only).
 */
export interface R1IntegrityPostCallFacts {
  readonly state: R1IntegrityPostCall;
  readonly videoS: number | null;
  readonly audioS: number | null;
}

export function r1IntegrityPostCallFacts(env: NodeJS.ProcessEnv): R1IntegrityPostCallFacts {
  return { state: r1IntegrityPostcallSwitch(env).on ? 'pending' : 'off', videoS: null, audioS: null };
}

// ── Access ─────────────────────────────────────────────────────────────────

export type R1IntegrityStaffAccess =
  | { readonly kind: 'not_found' }
  | { readonly kind: 'forbidden' }
  | { readonly kind: 'ok'; readonly roundId: string; readonly canReview: boolean };

/** The round, if this actor may read it, and whether they may decide (see the header). */
export async function r1IntegrityStaffAccess(
  store: Pick<R1IntegrityStaffStore, 'round' | 'candidateOwner'>,
  actor: R1IntegrityStaffActor,
  roundId: string,
): Promise<R1IntegrityStaffAccess> {
  if (!actor.active) return { kind: 'forbidden' };
  const round = await store.round(roundId);
  if (round === null) return { kind: 'not_found' };
  const candidate = await store.candidateOwner(round.candidateId);
  if (candidate === null) return { kind: 'not_found' };
  const owns = actor.appRole === 'interviewer' && candidate.ownerId === actor.id;
  if (actor.appRole !== 'admin' && actor.appRole !== 'viewer' && !owns) return { kind: 'forbidden' };
  return { kind: 'ok', roundId: round.id, canReview: actor.appRole === 'admin' || owns };
}

// ── Shapes ─────────────────────────────────────────────────────────────────

export interface R1IntegrityStaffReview {
  readonly decision: R1IntegrityDecision;
  readonly note: string;
  readonly reviewer_label: string;
  readonly at: string;
}

/** "You", or "Reviewer <first 4 of the staff id>" (the R1 review notes' convention). */
export function r1IntegrityReviewerLabel(reviewedBy: string, viewerId: string): string {
  return reviewedBy === viewerId ? 'You' : `Reviewer ${reviewedBy.slice(0, 4)}`;
}

function iso(value: string | null | undefined): string | null {
  if (typeof value !== 'string') return null;
  const ms = Date.parse(value);
  return Number.isFinite(ms) ? new Date(ms).toISOString() : null;
}

export function r1IntegrityReviewOf(row: R1IntegrityStaffReviewRow, viewerId: string): R1IntegrityStaffReview {
  return {
    decision: row.decision,
    note: row.note,
    reviewer_label: r1IntegrityReviewerLabel(row.reviewedBy, viewerId),
    at: iso(row.createdAt) ?? row.createdAt,
  };
}

/** Ruling R16: exactly confirmed, not_confirmed or none. */
export function r1IntegrityPostCallStatus(stored: string): 'confirmed' | 'not_confirmed' | 'none' {
  return stored === 'confirmed' || stored === 'not_confirmed' ? stored : 'none';
}

/** A flat object as stored (0173 keeps it flat); anything else reads as `{}`. */
function flat(value: unknown): Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value) ? { ...(value as Record<string, unknown>) } : {};
}

/** The phase of the transcript turn the flag starts in (the last timed turn at or before it), or null. */
export function r1IntegrityPhaseAt(turns: readonly R1IntegrityStaffTurn[], atMs: number): string | null {
  let best: R1IntegrityStaffTurn | null = null;
  for (const turn of turns) {
    if (turn.startedAtMs === null || turn.startedAtMs > atMs) continue;
    if (best === null || turn.startedAtMs > best.startedAtMs! || (turn.startedAtMs === best.startedAtMs && turn.turnIndex > best.turnIndex)) {
      best = turn;
    }
  }
  return best?.phase ?? null;
}

/**
 * Where a moment sits in the recording the Recording tab plays, in ms (see the header): exact from the
 * stored start; estimated from the first timed turn when the recording plays but has no stored start;
 * null when nothing plays or nothing anchors it.
 */
export function r1IntegrityOffset(
  atMs: number,
  recording: { readonly state: string; readonly started_at_ms: number | null },
  firstTurnMs: number | null,
): { readonly offset_ms: number | null; readonly offset_estimated: boolean } {
  if (!Number.isFinite(atMs) || (recording.state !== 'ready' && recording.state !== 'partial')) {
    return { offset_ms: null, offset_estimated: false };
  }
  if (typeof recording.started_at_ms === 'number' && Number.isFinite(recording.started_at_ms)) {
    return { offset_ms: Math.max(0, Math.round(atMs - recording.started_at_ms)), offset_estimated: false };
  }
  if (firstTurnMs !== null) return { offset_ms: Math.max(0, Math.round(atMs - firstTurnMs)), offset_estimated: true };
  return { offset_ms: null, offset_estimated: false };
}

/** Is an attempt made at `createdAt` covered by the round's latest withdrawal (the erase rule's test)? */
export function r1IntegrityAttemptWithdrawn(cutoff: number | undefined, createdAt: string): boolean {
  if (cutoff === undefined) return false;
  const at = Date.parse(createdAt);
  return !Number.isFinite(at) || at <= cutoff;
}

function nonNegativeInt(value: unknown): number | null {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0 ? value : null;
}

/**
 * Ruling R3 (one row per socket epoch): the latest report's status; the watched time summed across the
 * epochs; for a level (enrolment, source heights, the watcher's pre-wake) the newest value any epoch
 * reported; and the post-call and pre-wake facts. The counters a later field may need are summed the
 * same way (the 9.1 shape names none today).
 */
export function r1IntegrityHealthOf(input: {
  readonly rows: readonly R1IntegrityStaffHealthRow[];
  readonly session: { readonly startedAt: string | null; readonly endedAt: string | null } | null;
  readonly postCall: R1IntegrityPostCallFacts;
  readonly storedHeight: number | null;
  /** The API's own pre-wake record of the attempt's bot (0174), or null. */
  readonly prewake: string | null;
}): Record<string, unknown> | null {
  if (input.rows.length === 0) return null;
  const byTime = [...input.rows].sort((a, b) => {
    const apart = Date.parse(a.updatedAt) - Date.parse(b.updatedAt);
    return apart !== 0 ? apart : a.epoch - b.epoch;
  });
  const latest = byTime[byTime.length - 1]!;
  /** The newest non-null value of a field across the epochs. */
  const level = (name: string): unknown => {
    for (let i = byTime.length - 1; i >= 0; i -= 1) {
      const value = byTime[i]!.fields[name];
      if (value !== null && value !== undefined) return value;
    }
    return null;
  };
  const started = input.session?.startedAt ? Date.parse(input.session.startedAt) : Number.NaN;
  const ended = input.session?.endedAt ? Date.parse(input.session.endedAt) : Number.NaN;
  const callS = Number.isFinite(started) && Number.isFinite(ended) && ended >= started ? Math.floor((ended - started) / 1000) : null;
  // Watched: the time each socket epoch was reporting (first to last report), summed; never above the call.
  let watchedMs = 0;
  for (const row of byTime) {
    const span = Date.parse(row.updatedAt) - Date.parse(row.firstAt);
    if (Number.isFinite(span) && span > 0) watchedMs += span;
  }
  const watchedS = callS === null ? Math.floor(watchedMs / 1000) : Math.min(callS, Math.floor(watchedMs / 1000));
  const word = (value: unknown, allowed: readonly string[]): string | null =>
    typeof value === 'string' && allowed.includes(value) ? value : null;
  const enrol = ['done', 'insufficient', 'restarted', 'off'];
  const watcherPrewake = word(level('prewake'), ['ok', 'failed', 'none']);
  const prewake = input.prewake === 'ok' || input.prewake === 'failed' ? input.prewake : (watcherPrewake ?? 'none');
  return {
    status: word(latest.status, ['bound', 'lost', 'ended']),
    call_s: callS,
    live_watched_s: watchedS,
    post_call: input.postCall.state,
    post_call_video_s: input.postCall.videoS,
    post_call_audio_s: input.postCall.audioS,
    face_enrol: word(level('face_enrol'), enrol),
    voice_enrol: word(level('voice_enrol'), enrol),
    cam_src_height_p50: nonNegativeInt(level('cam_src_height_p50')),
    share_src_height_p50: nonNegativeInt(level('share_src_height_p50')),
    stored_height: input.storedHeight,
    prewake,
  };
}

// ── The read (9.1) ─────────────────────────────────────────────────────────

export interface R1IntegrityStaffReadDeps {
  readonly store: R1IntegrityStaffStore;
  readonly env: NodeJS.ProcessEnv;
  readonly nowMs: number;
  /** One closed alert when the stored rule settings fell back to code defaults. */
  readonly onRulesInvalid?: (kind: string) => void;
}

export type R1IntegrityStaffReadResult =
  | { readonly kind: 'not_found' }
  | { readonly kind: 'forbidden' }
  | {
      readonly kind: 'ok';
      readonly body: { readonly round_id: string; readonly can_review: boolean; readonly attempts: readonly Record<string, unknown>[] };
      readonly flagCount: number;
    };

async function currentRules(deps: Pick<R1IntegrityStaffReadDeps, 'store' | 'onRulesInvalid'>): Promise<R1IntegrityRules> {
  const resolved = resolveR1IntegrityRules(await deps.store.storedRules());
  if (resolved.invalid !== 'none') deps.onRulesInvalid?.(resolved.invalid);
  return resolved.rules;
}

function visible(rules: R1IntegrityRules, ruleId: string): boolean {
  return Object.prototype.hasOwnProperty.call(rules, ruleId) && rules[ruleId as keyof R1IntegrityRules].visible_to_reviewers;
}

/** `GET /api/interview-rounds/:id/integrity` (see the header). Throws on a read failure. */
export async function readR1IntegrityForStaff(
  deps: R1IntegrityStaffReadDeps,
  actor: R1IntegrityStaffActor,
  roundId: string,
): Promise<R1IntegrityStaffReadResult> {
  const access = await r1IntegrityStaffAccess(deps.store, actor, roundId);
  if (access.kind !== 'ok') return access;
  const empty = { round_id: access.roundId, can_review: access.canReview, attempts: [] as Record<string, unknown>[] };
  // The kill switch: nothing of integrity is read.
  if (r1IntegritySwitch(deps.env).setting === 'off') return { kind: 'ok', body: empty, flagCount: 0 };

  const id = access.roundId;
  const [attempts, sessions, recordings, meetVideos, cutoff, flagRows, interventions, reviews, rules] = await Promise.all([
    deps.store.attempts(id),
    deps.store.sessions(id),
    deps.store.recordings(id),
    deps.store.meetVideos(id),
    deps.store.withdrawalCutoff(id),
    deps.store.flags(id),
    deps.store.interventions(id),
    deps.store.reviews(id),
    currentRules(deps),
  ]);
  const shown = attempts.filter((attempt) => !r1IntegrityAttemptWithdrawn(cutoff, attempt.createdAt));
  const sessionIds = shown.map((attempt) => attempt.sessionId);
  if (sessionIds.length === 0) return { kind: 'ok', body: empty, flagCount: 0 };
  const health = await deps.store.health(sessionIds);
  const bookingIds = [...new Set(health.map((row) => row.bookingId).filter((value): value is string => value !== null))];
  const bots = bookingIds.length === 0 ? [] : await deps.store.bots(bookingIds);
  const postCall = r1IntegrityPostCallFacts(deps.env);

  // A post-call detection the pass matched to a live flag is shown on that live flag (`both`).
  const matched = new Set(flagRows.map((row) => row.postCallDetectionId).filter((value): value is string => value !== null));
  const latestReview = new Map<string, R1IntegrityStaffReviewRow>();
  for (const review of reviews) {
    const current = latestReview.get(review.flagId);
    const newer = current === undefined
      || Date.parse(review.createdAt) > Date.parse(current.createdAt)
      || (Date.parse(review.createdAt) === Date.parse(current.createdAt) && review.id > current.id);
    if (newer) latestReview.set(review.flagId, review);
  }
  const interventionOf = new Map<string, R1IntegrityStaffInterventionRow>();
  for (const row of interventions) interventionOf.set(row.flagId, row);

  const out: Record<string, unknown>[] = [];
  let flagCount = 0;
  for (const attempt of shown) {
    const sessionId = attempt.sessionId;
    const rows = flagRows.filter((row) => row.sessionId === sessionId && visible(rules, row.ruleId)
      && !(row.origin === 'post_call' && matched.has(row.detectionId)));
    const own = interventions.filter((row) => row.sessionId === sessionId);
    const turnIndexes = new Set<number>();
    for (const row of own) {
      if (row.lineTurnIndex !== null) turnIndexes.add(row.lineTurnIndex);
      for (const index of row.replyTurnIndexes ?? []) turnIndexes.add(index);
    }
    const healthRows = health.filter((row) => row.sessionId === sessionId);
    if (rows.length === 0 && healthRows.length === 0 && turnIndexes.size === 0) continue;

    const session = sessions.find((row) => row.id === sessionId) ?? null;
    const meet = meetVideos.find((row) => row.sessionId === sessionId) ?? null;
    const recordingRow = recordings.find((row) => row.session_id === sessionId) ?? null;
    const summary = withMeetVideo(
      summarizeRecording(recordingRow, deps.nowMs),
      meet === null ? null : { status: meet.status, recording_started_at: meet.recordingStartedAt, duration_ms: meet.durationMs },
    );
    const turns = rows.length === 0 ? [] : await deps.store.turns(sessionId);
    const anchors = turns.map((turn) => turn.startedAtMs).filter((ms): ms is number => ms !== null);
    const firstTurnMs = anchors.length === 0 ? null : Math.min(...anchors);
    const bookingOfAttempt = healthRows.map((row) => row.bookingId).find((value) => value !== null) ?? null;
    const bot = bookingOfAttempt === null ? null
      : [...bots].filter((row) => row.bookingId === bookingOfAttempt)
        .sort((a, b) => Date.parse(b.createdAt) - Date.parse(a.createdAt))[0] ?? null;

    const flags = rows.map((row) => {
      const startMs = Date.parse(row.startedAt);
      const phase = r1IntegrityPhaseAt(turns, startMs);
      const intervention = interventionOf.get(row.id);
      const review = latestReview.get(row.id);
      const postCallStatus = r1IntegrityPostCallStatus(row.postCallStatus);
      return {
        flag_id: row.id,
        rule_id: row.ruleId,
        engine: row.engine,
        origin: row.origin === 'live' && postCallStatus === 'confirmed' ? 'both' : row.origin,
        post_call_status: postCallStatus,
        participant_role: row.participantRole,
        started_at: iso(row.startedAt) ?? row.startedAt,
        ended_at: iso(row.endedAt),
        ...r1IntegrityOffset(startMs, summary, firstTurnMs),
        phase,
        excluded: PHASE_EXCLUDED_RULES.has(row.ruleId) && phase === TRANSITION_PHASE,
        calibrating: rules[row.ruleId as keyof R1IntegrityRules].calibrating,
        measured: flat(row.measured),
        thresholds: flat(row.thresholds),
        evidence_frames: Math.max(0, Math.min(3, row.evidenceFrames)),
        interventions: intervention === undefined || intervention.outcome === null ? [] : [{
          outcome: intervention.outcome,
          spoken_at: iso(intervention.spokenAt),
          neutral_answer_used: intervention.neutralAnswerUsed === true,
          after_check: intervention.afterCheck,
          liveness_response: intervention.livenessResponse,
        }],
        review: review === undefined ? null : r1IntegrityReviewOf(review, actor.id),
      };
    }).sort((a, b) => {
      const apart = Date.parse(a.started_at) - Date.parse(b.started_at);
      return apart !== 0 ? apart : a.flag_id < b.flag_id ? -1 : a.flag_id > b.flag_id ? 1 : 0;
    });
    flagCount += flags.length;
    out.push({
      session_id: sessionId,
      health: r1IntegrityHealthOf({
        rows: healthRows,
        session,
        postCall,
        storedHeight: meet !== null && meet.status === 'ready' ? meet.height : null,
        prewake: bot?.prewake ?? null,
      }),
      flags,
      integrity_turn_indexes: [...turnIndexes].sort((a, b) => a - b),
    });
  }
  return { kind: 'ok', body: { ...empty, attempts: out }, flagCount };
}

// ── The flag a still or a review is about (9.2, 9.3) ───────────────────────

export type R1IntegrityStaffFlagResult =
  | { readonly kind: 'not_found' }
  | { readonly kind: 'forbidden' }
  | { readonly kind: 'ok'; readonly flag: R1IntegrityStaffFlagRow; readonly canReview: boolean };

/**
 * One flag of a round the actor may read, of a rule reviewers may see, of an attempt whose consent
 * stands; anything else (the switch off included) is `not_found`.
 */
export async function r1IntegrityStaffFlag(
  deps: Pick<R1IntegrityStaffReadDeps, 'store' | 'env' | 'onRulesInvalid'>,
  actor: R1IntegrityStaffActor,
  roundId: string,
  flagId: string,
): Promise<R1IntegrityStaffFlagResult> {
  const access = await r1IntegrityStaffAccess(deps.store, actor, roundId);
  if (access.kind !== 'ok') return access;
  if (r1IntegritySwitch(deps.env).setting === 'off') return { kind: 'not_found' };
  const flag = await deps.store.flag(flagId);
  if (flag === null || flag.roundId !== access.roundId) return { kind: 'not_found' };
  const rules = await currentRules(deps);
  if (!visible(rules, flag.ruleId)) return { kind: 'not_found' };
  const [attempts, cutoff] = await Promise.all([deps.store.attempts(access.roundId), deps.store.withdrawalCutoff(access.roundId)]);
  const attempt = attempts.find((row) => row.sessionId === flag.sessionId);
  if (attempt === undefined || r1IntegrityAttemptWithdrawn(cutoff, attempt.createdAt)) return { kind: 'not_found' };
  return { kind: 'ok', flag, canReview: access.canReview };
}

/** The still key of a flag (the same key the watcher uploads to: routes/r1-integrity.ts). */
export function r1IntegrityStillKey(prefix: string, flagId: string, n: number): string {
  return `${prefix}integrity/${flagId}-${n}.jpg`;
}

/** The review body (contracts 9.3), strictly; or the field at fault. */
export function parseR1IntegrityReviewBody(body: unknown):
  | { readonly ok: true; readonly decision: R1IntegrityDecision; readonly note: string }
  | { readonly ok: false; readonly field: string } {
  if (typeof body !== 'object' || body === null || Array.isArray(body)) return { ok: false, field: 'decision' };
  const record = body as Record<string, unknown>;
  for (const key of Object.keys(record)) if (key !== 'decision' && key !== 'note') return { ok: false, field: 'body' };
  const decision = record.decision;
  if (typeof decision !== 'string' || !(R1_INTEGRITY_DECISIONS as readonly string[]).includes(decision)) return { ok: false, field: 'decision' };
  const note = record.note === undefined ? '' : record.note;
  // Characters as Postgres counts them; a NUL cannot be stored in text.
  if (typeof note !== 'string' || [...note].length > R1_INTEGRITY_NOTE_MAX || note.includes('\u0000')) return { ok: false, field: 'note' };
  return { ok: true, decision: decision as R1IntegrityDecision, note };
}
