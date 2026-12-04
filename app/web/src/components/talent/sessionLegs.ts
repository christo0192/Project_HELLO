/**
 * sessionLegs — pure helpers for the Review tab's per-leg view (M013 S02).
 *
 * A phone session can span several legs: the first call, then reconnects
 * after a drop. Each leg has its OWN recording file. The transcript is one
 * list for the whole session, so to seek within a leg's file a turn has to be
 * placed on the right leg and turned into an offset from THAT file's t = 0:
 *
 *   offset = (turn start − leg recording start) / 1000
 *
 * - The turn start is the turn's own epoch ms (`started_at_ms`), else the
 *   session anchor + `start_offset_sec` (LiveKit egress sessions).
 * - The leg recording start is the worker's `recording_started_at_ms` (or,
 *   for a LiveKit-egress leg, the session's egress anchor). A legacy worker
 *   leg has neither; it falls back to `answered_at + 1 s` (the worker
 *   starts recording about a second after the answer) and is marked
 *   approximate ("≈").
 *
 * No clock, no I/O: everything here is a function of its arguments.
 */

import type { CandidatePhoneAttempt, Session, TranscriptLine } from '../../types';
import { formatIstTime, formatIstTimeRange } from '../../lib/ist-datetime';
import { formatDurationSec } from './status';

/** Legacy legs: the worker began recording about this long after the answer. */
export const LEGACY_RECORDING_LAG_MS = 1000;
/**
 * A turn stamped a little before its leg was admitted (worker/API clock skew)
 * still belongs to that leg rather than the previous one.
 */
const LEG_BOUNDARY_SLACK_MS = 2000;

function instantMs(value: string | null | undefined): number | null {
  if (!value) return null;
  const ms = Date.parse(value);
  return Number.isFinite(ms) ? ms : null;
}

function finiteOrNull(value: number | null | undefined): number | null {
  return typeof value === 'number' && Number.isFinite(value) ? value : null;
}

/** Legs in the order they happened: admitted, then attempt number. */
export function sortLegs(attempts: readonly CandidatePhoneAttempt[]): CandidatePhoneAttempt[] {
  return attempts.slice().sort((a, b) => {
    const at = instantMs(a.admitted_at) ?? 0;
    const bt = instantMs(b.admitted_at) ?? 0;
    return at !== bt ? at - bt : a.attempt_seq - b.attempt_seq;
  });
}

/**
 * "Call 1 of 2 · first call", "Call 2 of 2 · reconnect" for a call reached through a real drop
 * (`reconnectedLegs`), else "Call 2 of 2": after a voicemail nothing was connected to reconnect.
 */
export function legTitle(index: number, total: number, reconnect: boolean): string {
  const role = index === 0 ? ' · first call' : reconnect ? ' · reconnect' : '';
  return `${legName(index, total)}${role}`;
}

/** Short name for the leg's player and its group heading. */
export function legName(index: number, total: number): string {
  return `Call ${index + 1} of ${total}`;
}

const legAnswered = (leg: CandidatePhoneAttempt) => instantMs(leg.connected_from ?? leg.answered_at) !== null;

/**
 * The call t = 0 of Review's clock stands on, by index: the first answered call that did not stop
 * before consent, else the first answered. A voicemail leaves the session reusable and the redial binds
 * to it, so such a call can come a day before the interview, and every call before this one takes no
 * part in the clock (`reviewTimeline.ts`). 0 when no call was answered.
 */
export function clockLegIndex(legs: readonly CandidatePhoneAttempt[]): number {
  const reached = legs.findIndex((leg) => legAnswered(leg) && leg.consent_stage !== 'before_consent');
  return reached >= 0 ? reached : Math.max(0, legs.findIndex(legAnswered));
}

/**
 * A call the line cut off mid-interview. Only a call that consented has an interview to lose: voicemail,
 * a refusal or a hang-up before the notice is simply a call that came first. `disconnected` is a
 * conversation that dropped, and a lease reclaim (`abandoned` with no outcome) one our side lost. A
 * call that deferred or withdrew is not a drop, whatever its outcome, and a stage we could not read
 * proves nothing, so the gap stays plain.
 */
function legDropped(leg: CandidatePhoneAttempt): boolean {
  if (leg.consent_stage !== 'after_consent') return false;
  if (leg.outcome_class === 'disconnected') return true;
  return leg.state === 'abandoned' && !leg.outcome_class && leg.abandon_reason !== 'infra_deferred';
}

/**
 * The calls reached through a real drop: each one's index, mapped to the index of the call the line cut
 * off. A call that stopped before consent carries nothing on, so a drop passes over it to the first
 * later answered call that did not, and a drop with no such call is in the map nowhere.
 */
export function reconnectedLegs(legs: readonly CandidatePhoneAttempt[]): ReadonlyMap<number, number> {
  const carried = new Map<number, number>();
  let cutOff: number | null = null;
  legs.forEach((leg, index) => {
    if (!legAnswered(leg)) return;
    if (cutOff !== null && leg.consent_stage !== 'before_consent') {
      carried.set(index, cutOff);
      cutOff = null;
    }
    if (legDropped(leg)) cutOff = index;
  });
  return carried;
}

/** A leg's recording can be asked for (the mint route decides the rest). */
export function legPlayable(leg: CandidatePhoneAttempt): boolean {
  return leg.recording.state === 'ready' || leg.recording.state === 'processing';
}

/** The call's recording is known to be gone (not merely absent or still processing). */
export function legRecordingLost(leg: CandidatePhoneAttempt): boolean {
  if (legPlayable(leg)) return false;
  const reason = leg.recording.reason;
  return (
    reason === 'recording_failed' ||
    reason === 'quarantined' ||
    reason === 'deleted' ||
    reason === 'revoked' ||
    // The viewer does not own this audio, so the mint would be refused too.
    reason === 'access_unavailable'
  );
}

/**
 * t = 0 of the leg's file, and whether it is the legacy estimate.
 *
 * In order: the worker's own `recording_started_at_ms`; else the session's
 * egress anchor when it falls inside this leg (a LiveKit-egress leg's file IS
 * the session recording, whose t = 0 that anchor is); else the legacy
 * `answered_at + 1 s` estimate.
 */
export function legRecordingAnchor(
  leg: CandidatePhoneAttempt,
  sessionAnchorMs?: number | null,
): { ms: number; approximate: boolean } | null {
  const exact = finiteOrNull(leg.recording_started_at_ms);
  if (exact !== null && exact > 0) return { ms: exact, approximate: false };
  const egress = finiteOrNull(sessionAnchorMs);
  if (egress !== null && egress > 0) {
    const admitted = instantMs(leg.admitted_at);
    const ended = instantMs(leg.connected_to ?? leg.ended_at);
    if (
      admitted !== null &&
      egress >= admitted - LEG_BOUNDARY_SLACK_MS &&
      (ended === null || egress <= ended)
    ) {
      return { ms: egress, approximate: false };
    }
  }
  const answered = instantMs(leg.connected_from ?? leg.answered_at);
  if (answered !== null) return { ms: answered + LEGACY_RECORDING_LAG_MS, approximate: true };
  return null;
}

/** A turn's absolute start: its own stamp, else the session anchor + offset. */
export function turnStartMs(turn: TranscriptLine, sessionAnchorMs: number | null | undefined): number | null {
  const own = finiteOrNull(turn.started_at_ms);
  if (own !== null && own > 0) return own;
  const anchor = finiteOrNull(sessionAnchorMs);
  const offset = finiteOrNull(turn.start_offset_sec);
  if (anchor !== null && anchor > 0 && offset !== null) return anchor + offset * 1000;
  return null;
}

/** A transcript turn as one leg's group shows it. */
export interface LegTurn {
  /** Index in the session transcript (stable React key). */
  index: number;
  /** `start_offset_sec` re-based on the seek target's file; null = cannot seek. */
  turn: TranscriptLine;
  /**
   * The turn's own start, seconds into ITS CALL (from when the call connected),
   * even when the call's recording cannot be played. null when the turn or the
   * call start is unknown. Display only: never a seek target.
   */
  callSec?: number | null;
  /** The turn's absolute start (epoch ms), for a clock-time fallback. */
  atMs?: number | null;
}

export interface LegGroup {
  /** null = the "no timing" bucket. */
  legIndex: number | null;
  turns: LegTurn[];
  /** Offsets are the legacy `answered_at + 1 s` estimate. */
  approximate: boolean;
  /**
   * Why this group's turns cannot start playback, in a recruiter's words, or
   * null when they can (or the group is the "no timing" bucket).
   */
  unseekableReason?: string | null;
}

/**
 * How the transcript seeks:
 * - `leg`: each turn seeks within its own leg's file;
 * - `session`: no leg can be played, so turns keep the session offsets and
 *   seek the session recording (the pre-S02 behaviour).
 */
export type LegSeekMode = 'leg' | 'session';

/**
 * Place every turn on a leg. A turn belongs to the latest leg admitted at or
 * before it (with a small slack for clock skew); one before the first leg
 * goes to the first. A turn with no start at all goes to the trailing
 * "no timing" group. Empty groups are dropped, so a leg with no turns (a
 * silent reconnect) still shows in the call list but adds no heading here.
 */
export function groupTurnsByLeg(
  transcript: readonly TranscriptLine[],
  legs: readonly CandidatePhoneAttempt[],
  sessionAnchorMs: number | null | undefined,
  seekMode: LegSeekMode,
): LegGroup[] {
  const starts = legs.map((leg) => instantMs(leg.admitted_at) ?? instantMs(leg.connected_from) ?? null);
  const anchors = legs.map((leg) => legRecordingAnchor(leg, sessionAnchorMs));
  const callStarts = legs.map((leg) => instantMs(leg.connected_from ?? leg.answered_at));
  // Session mode: the session recording's t = 0. The egress anchor when the
  // session has one (exact); else the best anchor of the call the clock
  // stands on (an estimate), so a voicemail a day earlier shifts nothing.
  const sessionExact = finiteOrNull(sessionAnchorMs);
  const sessionFallback =
    sessionExact !== null && sessionExact > 0
      ? null
      : (anchors[clockLegIndex(legs)] ?? anchors.find((a) => a !== null) ?? null);
  const byLeg: LegTurn[][] = legs.map(() => []);
  const untimed: LegTurn[] = [];
  const derivedApprox = new Set<number>();

  transcript.forEach((turn, index) => {
    const at = turnStartMs(turn, sessionAnchorMs);
    if (at === null || legs.length === 0) {
      untimed.push({
        index,
        turn: seekMode === 'session' ? turn : { ...turn, start_offset_sec: null },
        callSec: null,
        atMs: null,
      });
      return;
    }
    let legIndex = 0;
    for (let i = 0; i < legs.length; i++) {
      const start = starts[i];
      if (start !== null && start - LEG_BOUNDARY_SLACK_MS <= at) legIndex = i;
    }
    let offset: number | null;
    if (seekMode === 'session') {
      offset = finiteOrNull(turn.start_offset_sec);
      if (offset === null) {
        // The API left the offset null (no session anchor stored), but the
        // turn has its own clock time: place it against the best anchor.
        if (sessionExact !== null && sessionExact > 0) {
          offset = Math.round(Math.max(0, at - sessionExact)) / 1000;
        } else if (sessionFallback && at >= sessionFallback.ms && !legRecordingLost(legs[legIndex])) {
          // An ESTIMATE, so only for turns inside the recording's coverage
          // (not before it started) and never for a call whose recording
          // failed or was withheld.
          offset = Math.round(Math.max(0, at - sessionFallback.ms)) / 1000;
          derivedApprox.add(legIndex);
        }
      }
    } else {
      const anchor = anchors[legIndex];
      offset = anchor && legPlayable(legs[legIndex])
        ? Math.round(Math.max(0, at - anchor.ms)) / 1000
        : null;
    }
    const callStart = callStarts[legIndex];
    const callSec = callStart !== null ? Math.round(Math.max(0, at - callStart)) / 1000 : null;
    byLeg[legIndex].push({ index, turn: { ...turn, start_offset_sec: offset }, callSec, atMs: at });
  });

  const groups: LegGroup[] = byLeg
    .map((turns, legIndex) => ({
      legIndex,
      turns,
      approximate:
        seekMode === 'leg'
          ? anchors[legIndex]?.approximate === true &&
            turns.some((t) => t.turn.start_offset_sec != null)
          : derivedApprox.has(legIndex),
      unseekableReason:
        (seekMode === 'leg' && !legPlayable(legs[legIndex])) ||
        (seekMode === 'session' &&
          legRecordingLost(legs[legIndex]) &&
          turns.every((t) => t.turn.start_offset_sec == null))
          ? legUnseekableReason(legs[legIndex])
          : null,
    }))
    .filter((g) => g.turns.length > 0);
  if (untimed.length > 0) groups.push({ legIndex: null, turns: untimed, approximate: false, unseekableReason: null });
  return groups;
}

/**
 * The note shown over a call's turns when its recording cannot be played:
 * names the reason, so a turn is never labelled "no timing data" when its
 * time is known and only the audio is missing.
 */
export function legUnseekableReason(leg: CandidatePhoneAttempt): string {
  return unseekableWords(leg.recording.reason);
}

/** Why a call's turns cannot start playback, by the reason its recording gives. */
export function unseekableWords(reason: CandidatePhoneAttempt['recording']['reason']): string {
  switch (reason) {
    case 'recording_failed':
      return 'Recording failed for this call, so its turns cannot start playback.';
    case 'quarantined':
      return 'Recording withheld for this call (failed integrity check), so its turns cannot start playback.';
    case 'deleted':
      return 'Recording deleted for this call, so its turns cannot start playback.';
    case 'revoked':
      return 'Recording withdrawn for this call, so its turns cannot start playback.';
    case 'access_unavailable':
      return 'Recording access unavailable for this call, so its turns cannot start playback.';
    default:
      return 'No recording for this call, so its turns cannot start playback.';
  }
}

/**
 * Over the turns of a recording placed from its first turn, because the moment the file began was not
 * kept: a phone session whose call rows are gone, or an R1 recording with no stored start.
 */
export const FIRST_TURN_ESTIMATE_NOTE =
  'Times in this call (≈) are estimated from its first turn, so playback can start a moment early or late.';

/**
 * Whether a session's own recording is kept and may be played: the row names a file, and nothing has
 * deleted, withdrawn or quarantined it. Read from the bare session row (`GET /api/screening/:id`).
 */
export function sessionRecordingKept(session: Session | null | undefined): boolean {
  return (
    !!session?.recording_object_key
    && !session.recording_deleted_at
    && !session.recording_revoked_at
    && session.recording_quarantined !== true
  );
}

/**
 * Why a session's own recording cannot start playback, word for word as a call's would read. For a
 * session whose call rows are gone, so the turns stand on its recording alone.
 */
export function sessionUnseekableReason(session: Session | null | undefined): string {
  if (session?.recording_deleted_at) return unseekableWords('deleted');
  if (session?.recording_quarantined === true) return unseekableWords('quarantined');
  if (session?.recording_revoked_at) return unseekableWords('revoked');
  if (session?.recording_egress_status === 'failed') return unseekableWords('recording_failed');
  return unseekableWords(undefined);
}

/**
 * Why a listed leg cannot be played, in a recruiter's words. The same
 * wording as the call-attempt list, so one leg reads the same everywhere.
 */
export function legNoAudioLabel(reason: CandidatePhoneAttempt['recording']['reason']): string {
  switch (reason) {
    case 'access_unavailable':
      return 'Recording access unavailable';
    case 'recording_failed':
      return 'Recording unavailable (capture failed)';
    case 'quarantined':
      return 'Recording withheld (failed integrity check)';
    case 'deleted':
      return 'Recording deleted';
    case 'revoked':
      return 'Recording withdrawn';
    default:
      return 'No recording available';
  }
}

/*
 * One leg's figures and notes, in the words every surface uses (the Review
 * tab's leg rows and the Overview's call-attempt list), so the same leg never
 * reads two ways on one page.
 */

/** "Connected 09:00–09:02 IST (1m 15s)", "Connected from 09:04 IST", or "Not answered". */
export function legConnectedWords(leg: CandidatePhoneAttempt): string {
  const from = leg.connected_from ?? leg.answered_at;
  if (!from) return 'Not answered';
  const to = leg.connected_to;
  if (!to || leg.connected_to_source === 'unobserved' || leg.connected_to_source === 'detected') {
    return `Connected from ${formatIstTime(from)}`;
  }
  const length = leg.connected_sec != null ? ` (${formatDurationSec(leg.connected_sec)})` : '';
  return `Connected ${formatIstTimeRange(from, to)}${length}`;
}

/** "Recorded 53s", "Recorded ≈53s (estimated)", or null when unknown. */
export function legRecordedWords(leg: CandidatePhoneAttempt): string | null {
  if (leg.recorded_sec == null || !Number.isFinite(leg.recorded_sec)) return null;
  return leg.recorded_sec_estimated
    ? `Recorded ≈${formatDurationSec(leg.recorded_sec)} (estimated)`
    : `Recorded ${formatDurationSec(leg.recorded_sec)}`;
}

/**
 * The note for a leg whose end is not exactly known, or null: only the lease
 * reclaim ended it (`unobserved`), or only our reconciler check saw it end
 * (`detected`). Either `connected_to` is when the end was DETECTED, never the
 * real end, so it is named as such rather than shown as a call length. A call
 * that stopped before consent had no conversation on it to drop.
 */
export function legUnobservedNote(leg: CandidatePhoneAttempt): string | null {
  if (leg.connected_to_source === 'detected') {
    return leg.connected_to
      ? `End time approximate: our check found the call over by ${formatIstTime(leg.connected_to)}.`
      : 'End time approximate.';
  }
  if (leg.connected_to_source !== 'unobserved') return null;
  const unseen = leg.consent_stage === 'before_consent' ? 'End not observed' : 'Line dropped; end not observed';
  return leg.connected_to ? `${unseen} (detected ${formatIstTime(leg.connected_to)} by timeout).` : `${unseen}.`;
}

/**
 * Whether a leg's recording facts (length, tail note) may be shown: never for
 * a recording that cannot be played (deleted, withdrawn, quarantined, failed
 * or not readable). Every surface uses this, so one leg never reads
 * "Recorded 53s" next to "Recording deleted".
 */
export function legRecordingShown(leg: CandidatePhoneAttempt): boolean {
  return leg.recording.state !== 'unavailable';
}

/** " + 1 call of unknown length" / " + 2 calls of unknown length", or "". */
export function unknownLengthWords(count: number | null | undefined): string {
  if (typeof count !== 'number' || !Number.isFinite(count) || count < 1) return '';
  const n = Math.floor(count);
  return ` + ${n} ${n === 1 ? 'call' : 'calls'} of unknown length`;
}

/** The note for a leg whose recording may stop before the call did. */
export const LEG_TAIL_NOTE = 'This recording may end a few seconds before the call did.';

/**
 * The consent tag for a leg's recording (0105 retention, M013 D8), or null
 * for an ordinary consented leg. Every recording is kept; the tag says under
 * what consent it was captured or what the candidate did about it on THIS
 * leg. `note` is the line shown with the open player.
 */
export function legConsentTag(
  stage: CandidatePhoneAttempt['consent_stage'],
): { label: string; note: string } | null {
  const kept = 'kept under the 2026-09-26 retention decision. Every playback is logged.';
  switch (stage) {
    case 'before_consent':
      return {
        label: 'Recorded before consent',
        note: `Recorded before the candidate consented and ${kept}`,
      };
    case 'consent_withdrawn':
      return {
        label: 'Consent withdrawn – recording kept',
        note: `The candidate withdrew consent on this call. The recording up to that point is ${kept}`,
      };
    case 'deferred_after_consent':
      return {
        label: 'Callback requested after consent – recording kept',
        note: `The candidate consented, then asked to be called back later. The recording is ${kept}`,
      };
    default:
      return null;
  }
}

/**
 * The session picker's length words. A phone session shows what was
 * RECORDED across its legs, never `duration_sec`: that figure excludes a
 * dropped leg whose end was never observed, so it can contradict the files.
 * Other modes keep their own length.
 */
export function sessionLengthLabel(session: Session): string | null {
  if (session.mode === 'live') {
    const total = session.recorded_total_sec;
    const unknown = unknownLengthWords(session.recorded_unknown_legs);
    if (total == null || !Number.isFinite(total) || total <= 0) {
      // Audio exists but no length is known: say so, never "0s".
      return unknown ? 'Recorded, length unknown' : null;
    }
    const calls = session.recorded_legs ?? 0;
    // A partial sum is never presented as the total.
    return `Recorded ${formatDurationSec(total)}${calls > 1 ? ` across ${calls} calls` : ''}${unknown}`;
  }
  return session.duration_sec ? formatDurationSec(session.duration_sec) : null;
}

function positiveOrNull(value: number | null | undefined): number | null {
  return typeof value === 'number' && Number.isFinite(value) && value > 0 ? value : null;
}

/** The call figures the candidate header shows, all from ONE session. */
export interface HeadlineCallFacts {
  sessionId: string;
  /**
   * Time on the call. For a phone session only when every leg's end is known
   * (`connected_complete`), never `duration_sec`; null otherwise.
   */
  callSeconds: number | null;
  /** Phone sessions: audio recorded across the session's legs; else null. */
  recordedSeconds: number | null;
  /** How many legs that recorded total spans. */
  recordedCalls: number | null;
  /** Legs with audio of unknown length, left out of `recordedSeconds`. */
  recordedUnknownCalls: number | null;
  candidateWords: number | null;
}

/**
 * The session the header describes, and its figures: the LONGEST one by what
 * is actually known about it, not the latest (a nine-second consent-gate
 * drop must not stand for a seven-minute screen). A phone session's length
 * is its connected total when complete, else what was recorded across its
 * legs; `duration_sec` is never used for it, because it leaves out a dropped
 * leg whose end was never observed and so contradicts the recordings. Other
 * modes keep `duration_sec`. null when no session has a known positive
 * length, so the header shows no figure rather than a zero. An R1 role-play
 * session is not a screening call and never stands for one, however long it
 * ran.
 */
export function headlineCallFacts(sessions: readonly Session[]): HeadlineCallFacts | null {
  let best: HeadlineCallFacts | null = null;
  let bestLength = 0;
  for (const session of sessions) {
    if (session.interview_round_id != null) continue;
    let facts: HeadlineCallFacts;
    if (session.mode === 'live') {
      const recorded = positiveOrNull(session.recorded_total_sec);
      facts = {
        sessionId: session.id,
        callSeconds: session.connected_complete === true ? positiveOrNull(session.connected_total_sec) : null,
        recordedSeconds: recorded,
        recordedCalls: recorded !== null ? positiveOrNull(session.recorded_legs) : null,
        recordedUnknownCalls: recorded !== null ? positiveOrNull(session.recorded_unknown_legs) : null,
        candidateWords: session.candidate_words ?? null,
      };
    } else {
      facts = {
        sessionId: session.id,
        callSeconds: positiveOrNull(session.duration_sec),
        recordedSeconds: null,
        recordedCalls: null,
        recordedUnknownCalls: null,
        candidateWords: session.candidate_words ?? null,
      };
    }
    const length = Math.max(facts.callSeconds ?? 0, facts.recordedSeconds ?? 0);
    if (length > bestLength) {
      best = facts;
      bestLength = length;
    }
  }
  return best;
}

/** How far ahead of its start a phone turn lights. R1 has no tolerance: its clock is per frame. */
export const PHONE_HIGHLIGHT_TOLERANCE_SEC = 0.25;

/**
 * The turn being spoken at the playhead: the last one in START-TIME order whose start is at or before
 * `currentTime` (plus any tolerance), as a row index. List order plays no part, because a turn's index
 * can disagree with its time: an R1 candidate row reserves its index at the first transcript, while
 * its start is the earlier voice activity. A turn with no time is skipped. When starts tie (several
 * turns clamped to 0) the later row wins. For turns already in order this is the last matching row.
 */
export function activeTurnAt(
  starts: readonly (number | null | undefined)[],
  currentTime: number,
  toleranceSec = 0,
): number | null {
  let active: number | null = null;
  let activeStart = Number.NEGATIVE_INFINITY;
  for (let i = 0; i < starts.length; i++) {
    const start = starts[i];
    if (start != null && start <= currentTime + toleranceSec && start >= activeStart) {
      active = i;
      activeStart = start;
    }
  }
  return active;
}

/** The playing turn within one phone leg's group. */
export function activeTurnIn(
  turns: readonly LegTurn[],
  currentTime: number,
  toleranceSec = PHONE_HIGHLIGHT_TOLERANCE_SEC,
): number | null {
  return activeTurnAt(turns.map((t) => t.turn.start_offset_sec), currentTime, toleranceSec);
}
