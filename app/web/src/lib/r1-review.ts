/**
 * R1 review page, the pure half: what the address means, who is speaking, where each turn, phase,
 * quote and logged event sits on the recording, and every sentence the page says about a result.
 * No React, no network, no clock of its own, so each rule is pinned by a plain unit test.
 *
 * Staff-only. It sits beside `lib/r1.ts` on purpose, NOT in `lib/r1/` (the candidate side).
 *
 * Speakers. The worker stores the voice of an AI turn (`ai_voice`, 0136). An older turn has none, so
 * there the phase stands in for it: the learner speaks in the role-play, the interviewer (Dex)
 * everywhere else. That is the scorer's own proxy (`r1SpeakerLabel`, API), and it can be wrong for
 * a reply inside an aside.
 *
 * Talk. A bar needs a stored end that can be stood behind. A cut AI line's end is the latest its audio
 * can have stopped, so it can run late by the silence in that line (0136): it stays a tick, because
 * silence is never drawn as talk. `ai_played_ms` is not used for an end at all, as 0136 warns.
 *
 * Copy is sentence case. A stored code never reaches the screen: it is mapped to words, and an
 * unknown code to a neutral sentence.
 */
import { activeTurnAt } from '../components/talent/sessionLegs';
import { isEvidenceInsufficient } from './evidence-hold';
import { RECOMMENDATION_LABELS } from './recommendation-labels';
import { isMeetRound, linkLapsed, r1RoundResultView, r1StatusLabel } from './r1';
import { isPlayableState, r1RecordingStateCopy, turnMediaSec, viewState } from './r1-recording';
import type { Note } from '../types';
import type {
  R1RecordingSummary,
  R1ReviewAssessment,
  R1ReviewAttempt,
  R1ReviewEvent,
  R1ReviewResponse,
  R1ReviewRound,
  R1ReviewTurn,
  R1RoundStatus,
  R1Recommendation,
  R1ShownResult,
  R1StructuredSignal,
  R1TurnPhase,
} from './r1-types';

/* ── The address ──────────────────────────────────────────────────── */

/**
 * Where an R1 session lives: its recording on the review page. `attempt=n` is the place of the session
 * among its round's, in the order they started, which is the order the review lists its attempts. It is
 * left out when `sessions` does not hold this one, and the page then chooses the attempt itself.
 */
export function r1SessionHref(
  session: { id: string; interview_round_id?: string | null },
  sessions: ReadonlyArray<{ id: string; interview_round_id?: string | null; created_at: string | null }>,
): string {
  const round = session.interview_round_id;
  const startedAt = (item: { created_at: string | null }) => Date.parse(item.created_at ?? '') || 0;
  const started = sessions
    .filter((item) => item.interview_round_id === round)
    .sort((a, b) => startedAt(a) - startedAt(b));
  const place = started.findIndex((item) => item.id === session.id);
  const attempt = place === -1 ? '' : `attempt=${place + 1}&`;
  return `/interviews/${encodeURIComponent(String(round))}?${attempt}tab=recording`;
}

/** The tabs every reader of the review has, a shared viewer included (and the sign-in return-to keeps). */
export const R1_REVIEW_TABS = ['overview', 'briefing', 'resume', 'recording'] as const;
/**
 * M044: tabs for staff only, never for a shared viewer and never in the shared return-to allowlist. The
 * page draws Integrity only when the integrity read has something to show.
 */
export const R1_STAFF_REVIEW_TABS = ['integrity'] as const;
export type R1ReviewTab = (typeof R1_REVIEW_TABS)[number] | (typeof R1_STAFF_REVIEW_TABS)[number];

/**
 * An unknown tab opens Overview: a feedback link from a later build must not break the page. A staff tab
 * is read only when `staff` says this reader may have it.
 */
export function reviewTabFrom(value: string | null, staff = false): R1ReviewTab {
  if ((R1_REVIEW_TABS as readonly string[]).includes(value ?? '')) return value as R1ReviewTab;
  if (staff && (R1_STAFF_REVIEW_TABS as readonly string[]).includes(value ?? '')) return value as R1ReviewTab;
  return 'overview';
}

/** Seconds into the recording, from `?t=`. Null for anything that is not a position. */
export function cueSecFrom(value: string | null): number | null {
  if (value === null || !/^\d+(\.\d+)?$/.test(value)) return null;
  const sec = Number(value);
  return Number.isFinite(sec) ? sec : null;
}

/**
 * The attempt named in `?attempt=`, else the one that was scored, else the latest.
 *
 * The number is the attempt's place in the list, from 1, and not its `attempt_number`: a restart keeps
 * the number of the attempt it replaces (0119), so two attempts can share one. The list runs in the
 * order they started, so a place stays put as attempts are added. Inside the page an attempt is its
 * session; this is only how the address says which.
 */
export function reviewAttemptFrom(
  value: string | null,
  attempts: readonly R1ReviewAttempt[],
  assessment: Pick<R1ReviewAssessment, 'session_id'> | null,
): R1ReviewAttempt | null {
  const named = value !== null && /^[1-9]\d*$/.test(value) ? attempts[Number(value) - 1] : undefined;
  if (named) return named;
  const scored = attempts.find((attempt) => attempt.session_id === assessment?.session_id);
  return scored ?? attempts[attempts.length - 1] ?? null;
}

/** What `?attempt=` says for an attempt. Null: this session is not in the list. */
export function attemptParam(attempts: readonly Pick<R1ReviewAttempt, 'session_id'>[], sessionId: string): string | null {
  const index = attempts.findIndex((attempt) => attempt.session_id === sessionId);
  return index < 0 ? null : String(index + 1);
}

/* ── The player ───────────────────────────────────────────────────── */

export const R1_PLAYBACK_RATES = [0.75, 1, 1.25, 1.5, 1.75, 2] as const;

/* ── Speakers ─────────────────────────────────────────────────────── */

// The R1 interviewer is Lexy (owner, 2026-11-27; Dex before, from 2026-11-19); ai_voice
// `interviewer` maps to this label. Earlier transcripts retain the words spoken at the time and are
// shown verbatim, never rewritten.
export const R1_INTERVIEWER_LABEL = 'Lexy (AI interviewer)';

/** "Priya Nair (AI learner)"; "AI learner" when the worker's log does not name her. */
export function learnerLabel(name: string | null): string {
  return name ? `${name} (AI learner)` : 'AI learner';
}

export type R1SpeakerKind = 'candidate' | 'interviewer' | 'learner';

function speakerKindOf(turn: R1ReviewTurn): R1SpeakerKind {
  if (turn.speaker === 'candidate') return 'candidate';
  if (turn.ai_voice) return turn.ai_voice;
  return turn.phase === 'roleplay' ? 'learner' : 'interviewer';
}

/* ── Turns on the recording ───────────────────────────────────────── */

export interface R1Citation {
  /** The quote's number across the call: the same number on the strip and in the scorecard. */
  number: number;
  metric: string;
  quote: string;
}

export interface PlacedTurn extends R1ReviewTurn {
  /** Its place in `attempt.turns`. */
  row: number;
  speakerKind: R1SpeakerKind;
  speakerLabel: string;
  /** Seconds into the recording. Null: nothing anchors it, so it cannot seek. */
  startSec: number | null;
  /** A stored end that can be stood behind, or null. The start of the next turn is never used instead. */
  endSec: number | null;
  /** Seconds after the call's first timed turn, for the label when there is no recording. */
  callSec: number | null;
  /**
   * `startSec` is an estimate: the recording can play but its start was not stored, so the call's first
   * timed turn stands for the file's t = 0 (`placeTurns`). Prints "≈" and seeks by its own offset.
   */
  approximate?: boolean;
  citations: R1Citation[];
}

function metricName(name: string | null, index: number): string {
  return name?.trim() || `Metric ${index + 1}`;
}

/**
 * Every turn placed on the recording. A playable recording with no stored start (`started_at_ms`) is
 * placed from the call's first timed turn, as the phone Review places a call whose rows are gone: each
 * turn is marked `approximate`, prints "≈" and still plays. With a start, nothing changes.
 */
export function placeTurns(
  attempt: R1ReviewAttempt,
  candidateName: string,
  assessment: R1ReviewAssessment | null,
): PlacedTurn[] {
  const anchors = attempt.turns
    .map((turn) => turn.turn_started_at_ms)
    .filter((ms): ms is number => typeof ms === 'number');
  const firstMs = anchors.length > 0 ? Math.min(...anchors) : null;
  const sinceFirst = (ms: number | null | undefined) =>
    firstMs !== null && typeof ms === 'number' ? Math.max(0, (ms - firstMs) / 1000) : null;
  const estimated =
    firstMs !== null &&
    isPlayableState(viewState(attempt.recording)) &&
    turnMediaSec(firstMs, attempt.recording) === null;
  const turns = attempt.turns.map((turn, row): PlacedTurn => {
    const kind = speakerKindOf(turn);
    const cutOff = turn.speaker === 'bot' && turn.interrupted;
    return {
      ...turn,
      row,
      speakerKind: kind,
      speakerLabel:
        kind === 'candidate' ? candidateName : kind === 'learner' ? learnerLabel(attempt.learner_name) : R1_INTERVIEWER_LABEL,
      startSec: estimated ? sinceFirst(turn.turn_started_at_ms) : turnMediaSec(turn.turn_started_at_ms, attempt.recording),
      endSec: cutOff ? null : estimated ? sinceFirst(turn.turn_ended_at_ms) : turnMediaSec(turn.turn_ended_at_ms, attempt.recording),
      callSec: firstMs !== null && typeof turn.turn_started_at_ms === 'number' ? (turn.turn_started_at_ms - firstMs) / 1000 : null,
      approximate: estimated && typeof turn.turn_started_at_ms === 'number',
      citations: [],
    };
  });
  // Evidence names turns of the attempt that was scored, and no other.
  if (assessment?.session_id !== attempt.session_id) return turns;
  for (const mark of evidenceMarks(assessment, turns)) {
    if (mark.row !== null) turns[mark.row].citations.push({ number: mark.number, metric: mark.metric, quote: mark.quote });
  }
  return turns;
}

/** The row at a position, by the highlight rule itself (`activeTurnAt`). */
export function cuedRow(turns: readonly PlacedTurn[], sec: number): number | null {
  return activeTurnAt(turns.map((turn) => turn.startSec), sec);
}

/**
 * The recording's length; a turn past it stretches the scale rather than fall off the end. With no stored
 * length the last turn's start is only how far the scale is known to reach, and a note pinned after it was
 * pinned to playing media, so it reaches further. A stored length needs no help from a note.
 */
export function reviewDurationSec(
  attempt: R1ReviewAttempt,
  turns: readonly PlacedTurn[],
  notes: readonly { sec: number | null }[] = [],
): number {
  const stored = attempt.recording.duration_ms;
  const pinned = typeof stored === 'number' ? [] : notes.map((note) => note.sec ?? 0);
  return Math.max(typeof stored === 'number' ? stored / 1000 : 0, ...turns.map((turn) => turn.startSec ?? 0), ...pinned, 0);
}

/* ── Phases ───────────────────────────────────────────────────────── */

const PHASE_LABEL: Readonly<Record<R1TurnPhase, string>> = {
  opening: 'Opening',
  icebreaker: 'Icebreaker',
  transition: 'Transition',
  roleplay: 'Role-play',
  aside: 'Aside',
  roleplay_exit: 'Role-play exit',
  wrapup: 'Wrap-up',
  closing: 'Closing',
  // A structured interview's own phases (0234).
  intro: 'Introduction',
  qualify: 'Must-have checks',
  core: 'Main interview',
};

export function phaseLabel(phase: R1TurnPhase | null): string | null {
  return phase ? PHASE_LABEL[phase] ?? null : null;
}

export interface PhaseSegment {
  phase: R1TurnPhase;
  label: string;
  startSec: number;
  endSec: number;
}

/** Neighbouring turns of one phase, in time order. A turn with no phase stays in the one before it. */
export function phaseSegments(turns: readonly PlacedTurn[], durationSec: number): PhaseSegment[] {
  const timed = turns
    .filter((turn): turn is PlacedTurn & { startSec: number } => turn.startSec !== null)
    .sort((a, b) => a.startSec - b.startSec);
  const segments: PhaseSegment[] = [];
  for (const turn of timed) {
    const label = phaseLabel(turn.phase);
    if (!turn.phase || !label) continue;
    const last = segments[segments.length - 1];
    if (last?.phase === turn.phase) continue;
    if (last) last.endSec = turn.startSec;
    segments.push({ phase: turn.phase, label, startSec: turn.startSec, endSec: durationSec });
  }
  return segments;
}

/** The role-play clock's two lines: when an offer to wrap up may first come, and when it ends. */
const ROLE_PLAY_MARKS = [
  { rSec: 14 * 60, label: '14:00', detail: 'Earliest offer to wrap up' },
  { rSec: 20 * 60, label: '20:00', detail: 'End of the role-play' },
] as const;

/**
 * The staged role-play (M037) runs up to 25:00 and closes on an earned decision stage, not on a wrap-up
 * offer at a fixed minute, so its clock has one line. Chosen by the attempt's own call map, never today's
 * rollout: a legacy attempt keeps 14:00 and 20:00.
 */
export const STAGED_ROLE_PLAY_MARKS: ReadonlyArray<{ rSec: number; label: string; detail: string }> = [
  { rSec: 25 * 60, label: '25:00', detail: 'End of the role-play' },
];

export interface RolePlayMark {
  sec: number;
  label: string;
  detail: string;
}

/**
 * 14:00 and 20:00 are readings of the role-play clock, not of the call: it starts at the pickup and
 * stops through an aside. A mark the role-play never reached is not drawn.
 */
export function rolePlayMarks(
  segments: readonly PhaseSegment[],
  plan: ReadonlyArray<{ rSec: number; label: string; detail: string }> = ROLE_PLAY_MARKS,
): RolePlayMark[] {
  const marks: RolePlayMark[] = [];
  let elapsed = 0;
  let started = false;
  for (const segment of segments) {
    if (segment.phase === 'roleplay') {
      started = true;
      const length = segment.endSec - segment.startSec;
      for (const { rSec, label, detail } of plan) {
        if (rSec > elapsed && rSec <= elapsed + length) marks.push({ sec: segment.startSec + (rSec - elapsed), label, detail });
      }
      elapsed += length;
    } else if (started && segment.phase !== 'aside') {
      break;
    }
  }
  return marks;
}

/* ── Evidence ─────────────────────────────────────────────────────── */

export interface EvidenceMark {
  number: number;
  metricId: string;
  metric: string;
  turnIndex: number;
  quote: string;
  /** Null: the quote names a turn this attempt does not have. It is still shown, unplaced. */
  row: number | null;
  startSec: number | null;
}

/** Every quote in the assessment, numbered in call order. */
export function evidenceMarks(assessment: R1ReviewAssessment | null, turns: readonly PlacedTurn[]): EvidenceMark[] {
  if (!assessment) return [];
  const byIndex = new Map(turns.map((turn) => [turn.turn_index, turn]));
  return assessment.metric_results
    .flatMap((metric, index) =>
      metric.evidence.map((item) => {
        const turn = byIndex.get(item.turn_index);
        return {
          metricId: metric.metric_id,
          metric: metricName(metric.name, index),
          turnIndex: item.turn_index,
          quote: item.quote,
          row: turn?.row ?? null,
          startSec: turn?.startSec ?? null,
        };
      }),
    )
    .sort((a, b) => a.turnIndex - b.turnIndex)
    .map((mark, index) => ({ ...mark, number: index + 1 }));
}

/**
 * Where in `text` the cited quotes are, as merged `[start, end)` ranges. A quote can carry the
 * scorer's truncation mark; one the words do not contain draws nothing, and the row still says it
 * was cited.
 */
export function highlightRanges(text: string, quotes: readonly string[]): Array<[number, number]> {
  const haystack = text.toLowerCase();
  const ranges: Array<[number, number]> = [];
  for (const quote of quotes) {
    const needle = quote.toLowerCase().replace(/[….\s]+$/u, '').trim();
    if (!needle) continue;
    const at = haystack.indexOf(needle);
    if (at >= 0) ranges.push([at, at + needle.length]);
  }
  ranges.sort((a, b) => a[0] - b[0]);
  const merged: Array<[number, number]> = [];
  for (const range of ranges) {
    const last = merged[merged.length - 1];
    if (last && range[0] <= last[1]) last[1] = Math.max(last[1], range[1]);
    else merged.push([range[0], range[1]]);
  }
  return merged;
}

/* ── The log ──────────────────────────────────────────────────────── */

const needOrdinal = (need: string | null): string | null => /^H(\d)$/.exec(need ?? '')?.[1] ?? null;

function eventWords(event: R1ReviewEvent): string | null {
  switch (event.event_type) {
    case 'need_revealed': {
      const ordinal = needOrdinal(event.need);
      return ordinal ? `Need ${ordinal} revealed` : 'Need revealed';
    }
    case 'family_delivered':
      return 'Objection raised';
    case 'push_delivered':
      return 'Objection pressed';
    case 'counter_delivered':
      return 'Counter-offer made';
    case 'discount_detected':
      return 'Discount offered';
    case 'guard_hit':
      return 'Learner guard triggered';
    default:
      return null;
  }
}

export interface EventMark {
  key: string;
  label: string;
  turnIndex: number;
  row: number;
  startSec: number | null;
}

/** This attempt's logged moments that sit at a turn and that the page has words for. */
export function eventMarks(events: readonly R1ReviewEvent[], sessionId: string, turns: readonly PlacedTurn[]): EventMark[] {
  const byIndex = new Map(turns.map((turn) => [turn.turn_index, turn]));
  return events.flatMap((event, index) => {
    const label = eventWords(event);
    const turn = event.turn_index === null ? undefined : byIndex.get(event.turn_index);
    if (event.session_id !== sessionId || !label || !turn) return [];
    return [{ key: `${event.event_type}-${index}`, label, turnIndex: turn.turn_index, row: turn.row, startSec: turn.startSec }];
  });
}

/* ── Notes ────────────────────────────────────────────────────────── */

/** The API's window on a note's time (0137). */
const NOTE_MEDIA_MS_MAX = 86_400_000;

export interface AttemptNote extends Note {
  /** Seconds into the recording. Null: the note names no moment. */
  sec: number | null;
}

/**
 * The notes of one attempt, in the order of the recording, and then the ones with no time. A note on the
 * round alone belongs to each attempt. The answer runs oldest first, so a tie stays as it was written.
 */
export function attemptNotes(notes: readonly Note[], sessionId: string): AttemptNote[] {
  const place = (note: AttemptNote) => note.sec ?? Number.MAX_SAFE_INTEGER;
  return notes
    .filter((note) => (note.session_id ?? sessionId) === sessionId)
    .map((note) => ({ ...note, sec: typeof note.media_ms === 'number' ? note.media_ms / 1000 : null }))
    .sort((a, b) => place(a) - place(b));
}

/** The playhead as a note's time. Rounded down: the clock floors too, so a note prints the second it was added at. */
export function noteMediaMs(sec: number): number {
  const ms = Math.floor(sec * 1000);
  return Number.isFinite(ms) ? Math.min(NOTE_MEDIA_MS_MAX, Math.max(0, ms)) : 0;
}

/**
 * Who wrote a note, as far as this page may say. Staff names are not available to it: an allowlist email
 * never reaches a non-admin, and no other name is held. "You" is known, and a short piece of the opaque id
 * tells two colleagues apart. Never a guess at a name.
 */
export function noteAuthor(authorId: string, reviewerId: string | null): string {
  return authorId === reviewerId ? 'You' : `Reviewer ${authorId.slice(0, 4)}`;
}

export interface NeedReveal {
  need: string;
  label: string;
  /** The log has the reveal. Its turn can still be unknown: the worker could not map it to one. */
  revealed: boolean;
  turnIndex: number | null;
  row: number | null;
  startSec: number | null;
}

/** The learner's three held-back needs, revealed or not. */
export function neededReveals(events: readonly R1ReviewEvent[], sessionId: string, turns: readonly PlacedTurn[]): NeedReveal[] {
  const byIndex = new Map(turns.map((turn) => [turn.turn_index, turn]));
  return ['H1', 'H2', 'H3'].map((need) => {
    const event = events.find((item) => item.session_id === sessionId && item.event_type === 'need_revealed' && item.need === need);
    const turn = event?.turn_index == null ? undefined : byIndex.get(event.turn_index);
    return {
      need,
      label: `Need ${needOrdinal(need)}`,
      revealed: event !== undefined,
      turnIndex: event?.turn_index ?? null,
      row: turn?.row ?? null,
      startSec: turn?.startSec ?? null,
    };
  });
}

/* ── Where the round stands ───────────────────────────────────────── */

export type R1ReviewStage = 'withheld' | 'scored' | 'not_scored' | 'scoring' | 'invited' | 'in_progress' | 'link_open' | 'closed';

/** The scorecard of the attempt on screen, when a later attempt replaced it as the round's result. */
export function replacedAssessmentOf(
  review: Pick<R1ReviewResponse, 'assessment' | 'replaced_assessments'>,
  attempt: Pick<R1ReviewAttempt, 'session_id'> | null,
): R1ReviewAssessment | null {
  if (!attempt || review.assessment?.session_id === attempt.session_id) return null;
  return review.replaced_assessments?.find((item) => item.session_id === attempt.session_id) ?? null;
}

const notScored = (assessment: R1ReviewAssessment): boolean =>
  assessment.raw_recommendation === 'human_review' || assessment.recommendation === null;

/**
 * How long after an attempt ends a score is still expected. The scorer's own limits are far shorter:
 * a provider outage defers for about an hour, and a job that gives up leaves a placeholder. Past this
 * no job exists: an attempt from before 0126, or a round left with no live consent.
 */
export const R1_SCORE_WAIT_MS = 24 * 60 * 60 * 1000;

/**
 * Whether a score can still arrive for an attempt. A completed session is queued; a failed one only
 * when the attempt counted (0126); and none is promised once consent is withdrawn, which stops the
 * scoring of the interview.
 */
export function scoreCanArrive(
  attempt: Pick<R1ReviewAttempt, 'consent_withdrawn' | 'session_status' | 'counted' | 'started_at' | 'ended_at'>,
  roundCreatedAt: string,
  nowMs: number,
): boolean {
  if (attempt.consent_withdrawn) return false;
  if (attempt.session_status !== 'completed' && !(attempt.session_status === 'failed' && attempt.counted)) return false;
  return nowMs - Date.parse(attempt.ended_at ?? attempt.started_at ?? roundCreatedAt) < R1_SCORE_WAIT_MS;
}

/**
 * Whether anyone is in an interview now. The round's own status cannot say: an attempt that ended
 * uncounted leaves it `in_progress` until the link lapses (`r1_settle_attempt`), with nobody in it.
 */
export function roundIsRunning(attempts: readonly Pick<R1ReviewAttempt, 'in_progress'>[]): boolean {
  return attempts.some((attempt) => attempt.in_progress);
}

/**
 * The status a round reads as. A link past its expiry is expired whatever is stored, though the
 * interview that outlasted it runs on.
 */
export function shownRoundStatus(
  round: Pick<R1ReviewRound, 'status'> & { expires_at: string | null },
  attempts: readonly Pick<R1ReviewAttempt, 'in_progress'>[],
  nowMs: number,
): R1RoundStatus {
  return !roundIsRunning(attempts) && linkLapsed(round, nowMs) ? 'expired' : round.status;
}

/**
 * Where a round stands, in a word, on a queue row, on the candidate's R1 tab and on the review. An
 * in_progress round with nobody in it is an open link. A Meet round has no link, so it reads "Not
 * started" before anyone joins and "Open" when nobody is in it; every other word is the same.
 */
export function roundStatusWord(
  round: Pick<R1ReviewRound, 'status' | 'channel'> & { expires_at: string | null },
  attempts: readonly Pick<R1ReviewAttempt, 'in_progress'>[],
  nowMs: number,
): string {
  const status = shownRoundStatus(round, attempts, nowMs);
  const meet = isMeetRound(round);
  if (status === 'in_progress' && !roundIsRunning(attempts)) return meet ? 'Open' : 'Link open';
  if (status === 'invited' && meet) return 'Not started';
  return r1StatusLabel(status);
}

/**
 * When a pending rejection lands, or null when none is pending. The date alone cannot say: the sweep
 * that applies a rejection leaves `pending_reject_until` on the row (0122).
 */
export function rejectionPendingUntil(round: Pick<R1ReviewRound, 'status_write' | 'pending_reject_until'>): string | null {
  return round.status_write === 'pending_reject' ? round.pending_reject_until : null;
}

export function reviewStage(review: Pick<R1ReviewResponse, 'round' | 'attempts' | 'assessment'>, nowMs: number): R1ReviewStage {
  const { round, attempts, assessment } = review;
  if (round.scores_withheld) return 'withheld';
  if (assessment) {
    // What the API shows (owner 2026-11-26 / 2026-12-02): every scored interview has its verdict, a
    // failed check is a warning beside it. An older API sends no `shown`: then only a valid gated score
    // reaches the round (0122) and anything else is not scored.
    if (assessment.shown) return assessment.shown.state === 'verdict' ? 'scored' : 'not_scored';
    return notScored(assessment) || !round.recommendation ? 'not_scored' : 'scored';
  }
  if (attempts.some((attempt) => scoreCanArrive(attempt, round.created_at, nowMs))) return 'scoring';
  const running = roundIsRunning(attempts);
  if (round.status === 'completed' || round.status === 'expired' || round.status === 'cancelled') return 'closed';
  if (!running && linkLapsed(round, nowMs)) return 'closed';
  if (round.status !== 'in_progress') return 'invited';
  return running ? 'in_progress' : 'link_open';
}

/** "Not enough role-play" in words, with the count when it was recorded. */
export function notEnoughRoleplaySentence(turns: number | null, minTurns: number): string {
  return turns === null
    ? `Not scored: there was not enough role-play to score. At least ${minTurns} answers from the candidate in the role-play are needed.`
    : `Not scored: there was not enough role-play to score. The candidate gave ${turns} role-play ${turns === 1 ? 'answer' : 'answers'}; at least ${minTurns} are needed.`;
}

export function notScoredSentence(assessment: R1ReviewAssessment): string {
  const shown = assessment.shown;
  if (shown?.state === 'not_enough_roleplay') return notEnoughRoleplaySentence(shown.qualifying_turns, shown.min_turns);
  if (shown?.state === 'cut_short') return STRUCTURED_CUT_SHORT_SENTENCE;
  switch (assessment.r1.outcome) {
    case 'no_candidate_speech':
      return 'Not scored: the candidate said too little in the scored phases.';
    case 'scored':
      return 'Not scored: the interview did not pass its checks.';
    default:
      return 'Not scored: scoring could not be completed.';
  }
}

export interface R1Verdict {
  word: string;
  /** Position, not colour: full is Select, half Borderline, empty Reject. */
  mark: 'full' | 'half' | 'empty';
  overall: number | null;
  /** A check failed or the scoring runs did not fully agree: the verdict stands, with warnings. */
  warnings?: boolean;
}

const VERDICT_MARK = { advance: 'full', hold: 'half', reject: 'empty' } as const;

/** A round's verdict, read through its `result` when the API sends one (`r1RoundResultView`). */
export function verdictOf(round: Pick<R1ReviewRound, 'recommendation' | 'overall'> & { result?: R1ShownResult | null }): R1Verdict | null {
  const view = r1RoundResultView(round);
  if (!view.recommendation) return null;
  return {
    word: RECOMMENDATION_LABELS[view.recommendation],
    mark: VERDICT_MARK[view.recommendation],
    overall: view.overall,
    ...(view.hasWarnings ? { warnings: true } : {}),
  };
}

/** The verdict an assessment shows: its `shown` verdict, or (an older API) the round's, as before. */
export function assessmentVerdictOf(
  assessment: Pick<R1ReviewAssessment, 'shown'>,
  round: Pick<R1ReviewRound, 'recommendation' | 'overall'>,
): R1Verdict | null {
  const shown = assessment.shown;
  if (!shown) return verdictOf(round);
  if (shown.state !== 'verdict' || !shown.recommendation) return null;
  return {
    word: RECOMMENDATION_LABELS[shown.recommendation],
    mark: VERDICT_MARK[shown.recommendation],
    overall: shown.overall,
    ...(shown.has_warnings ? { warnings: true } : {}),
  };
}

/**
 * The plain-language line beside a verdict with warnings, or null. A result recorded before the rule
 * (`source` `stored`) also says that no status change was made from it.
 */
export function verdictWarningSentence(assessment: Pick<R1ReviewAssessment, 'shown'>): string | null {
  const shown = assessment.shown;
  if (shown?.state !== 'verdict') return null;
  if (shown.source === 'stored') {
    return 'This verdict has warnings: some checks did not pass (listed under "Check before trusting it"). '
      + 'It was recorded while verdicts with failed checks were withheld, so it is here for review only: no status change was made from it.';
  }
  return shown.has_warnings
    ? 'This verdict has warnings: some checks did not pass (listed under "Check before trusting it"). Check them before relying on it.'
    : null;
}

/**
 * The phone screening's one line, in the candidate header's own terms. A held score is no result to
 * set beside the R1 verdict, so it gives no verdict or figure at all.
 */
export function phoneResultWords(phone: NonNullable<R1ReviewResponse['phone_screening']>): string | null {
  if (isEvidenceInsufficient(phone)) return 'Held: not enough evidence';
  const word = phone.recommendation ? (RECOMMENDATION_LABELS as Readonly<Record<string, string>>)[phone.recommendation] : null;
  const figure = phone.overall_score === null ? null : Math.round(phone.overall_score);
  const result = [word, figure].filter((part) => part !== null && part !== undefined).join(' ');
  if (!result) return null;
  return phone.scoring_status === 'incomplete_evidence' ? `${result}, provisional` : result;
}

/* ── Check before trusting it ─────────────────────────────────────── */

const CHECK_WORDS: Readonly<Record<string, string>> = {
  roleplay_duration_unknown: 'The length of the role-play could not be measured.',
  roleplay_too_short: 'The role-play was too short to score reliably.',
  too_few_candidate_turns: 'The candidate took too few turns in the role-play.',
  family_missing: 'The learner did not raise every planned objection.',
  push_missing: 'The learner did not press every planned objection.',
  family_slip: 'An objection came later than planned.',
  family_slip_unknown: 'The timing of an objection could not be confirmed.',
  counter_missing: 'The learner did not make the planned counter-offer.',
  counter_slip: 'The counter-offer came later than planned.',
  counter_slip_unknown: 'The timing of the counter-offer could not be confirmed.',
  need_reveal_turn_unknown: 'The turn where a need was revealed could not be confirmed.',
  unprobed_reveal: 'A need came out without the candidate asking for it.',
  out_of_level_commitment: 'The learner committed further than the script allows.',
  out_of_level_concession: 'The learner conceded further than the script allows.',
  guard_hits: 'The learner went off script too often.',
  fidelity_facts_missing: 'The facts about how the interview ran were not recorded.',
  latency_unknown: 'The AI voice\'s response time could not be measured.',
  latency_p95_exceeded: 'The AI voice was slow to respond.',
  stt_sanity: 'The speech-to-text looked unreliable.',
  scoring_incomplete: 'Scoring did not finish.',
  runs_disagree: 'The scoring runs disagreed.',
  evidence_invalid: 'A quote could not be matched to the transcript.',
  system_failure_outcome: 'The interview ended on a system failure.',
  session_not_completed: 'The interview did not finish.',
  session_not_clean: 'The interview did not end cleanly.',
  media_off_outcome: 'The interviewer ended the interview because the candidate\'s camera or microphone stayed off.',
};

const OTHER_CHECK = 'Another check did not pass.';

/** A placeholder row's only failure: the "Not scored" headline already says it. */
const HEADLINE_CODES: ReadonlySet<string> = new Set(['no_candidate_speech', 'scoring_failed', 'r1_scorecard_mismatch', 'too_little_roleplay']);

/** "family_missing:f2" -> its plain sentence. The family is detail a reviewer cannot act on. */
function checkWords(code: string): string {
  return CHECK_WORDS[code.split(':')[0]] ?? OTHER_CHECK;
}

export interface TrustCheck {
  key: string;
  text: string;
}

function recordingCheck(summary: R1RecordingSummary): string | null {
  const copy = r1RecordingStateCopy(summary);
  if (viewState(summary) === 'partial' || copy.notice) return copy.notice;
  // A Google Meet interview's video (0155): said plainly while it is not the one playing.
  if (summary.meet_video === 'pending') return 'The video of the Google Meet is still being saved. The audio recording plays meanwhile.';
  if (summary.meet_video === 'unavailable') return 'The video of the Google Meet is not available. The audio recording plays instead.';
  return summary.has_video === false ? 'This is an audio-only recording.' : null;
}

/** Everything that should slow a reader down: failed checks, a disagreement, an incomplete recording. */
export function trustChecks(assessment: R1ReviewAssessment | null, attempt: R1ReviewAttempt | null): TrustCheck[] {
  const sentences: string[] = [];
  const add = (sentence: string | null) => {
    if (sentence && !sentences.includes(sentence)) sentences.push(sentence);
  };
  if (assessment) {
    const { gate, administration_quality: quality, agreement } = assessment.r1;
    for (const code of [...(gate?.failures ?? []), ...(quality?.failures ?? [])]) {
      if (!HEADLINE_CODES.has(code)) add(checkWords(code));
    }
    if (agreement?.runs_agree === false) add(CHECK_WORDS.runs_disagree);
  }
  if (attempt) add(recordingCheck(attempt.recording));
  return sentences.map((text) => ({ key: text, text }));
}

/* ── Bands on the strip ───────────────────────────────────────────── */

export interface RecordingBand {
  startSec: number;
  endSec: number;
  label: string;
}

/** Where the recording is not the whole picture. */
export function recordingBands(summary: R1RecordingSummary, durationSec: number): RecordingBand[] {
  if (summary.has_video === false) return [{ startSec: 0, endSec: durationSec, label: 'Audio only' }];
  if (typeof summary.degraded_at_ms === 'number') {
    return [{ startSec: summary.degraded_at_ms / 1000, endSec: durationSec, label: 'Audio only' }];
  }
  return viewState(summary) === 'partial' ? [{ startSec: 0, endSec: durationSec, label: 'Partial recording' }] : [];
}

/* ── A structured interview's result (structured Lexy bots) ───────── */

/**
 * The review's `structured` block (design v3, 1.3 and 6.6; API `lib/r1/structured/review.ts`), read into
 * what the page draws. It checks every field and skips what it does not understand: a missing or
 * malformed part is left out, never a crash. Text the API wrote (titles, reasons, rationales, quotes,
 * requirements) is shown as it comes; a stored code (a status, a flag, a warning) only through the word
 * maps below, and an unknown code as a neutral sentence. A field the API leaves out for a shared viewer
 * (requirements, pass rules, level texts, weights, goals) stays undefined, so nothing stands in for it.
 */

export const STRUCTURED_CUT_SHORT_SENTENCE = 'Cut short: not enough of the interview to rate.';

export const STRUCTURED_SIGNALS: readonly R1StructuredSignal[] = ['strong_no', 'no', 'mixed', 'yes', 'strong_yes'];

const SIGNAL_WORDS: Readonly<Record<R1StructuredSignal, string>> = {
  strong_no: 'Strong no',
  no: 'No',
  mixed: 'Mixed',
  yes: 'Yes',
  strong_yes: 'Strong yes',
};

export type StructuredState = 'pending' | 'withheld' | 'verdict' | 'cut_short' | 'not_scored';
export type StructuredCheckResult = 'passed' | 'not_met' | 'not_clear';

export interface StructuredEvidenceView {
  turnIndex: number;
  quote: string;
  /** From another answer of the same part of the interview, not the topic's own. */
  outsideTopic: boolean;
}

export interface StructuredLevelView {
  signal: R1StructuredSignal;
  word: string;
  text: string;
}

export interface StructuredTopicView {
  id: string;
  title: string;
  kind: string | null;
  status: string | null;
  rated: boolean;
  /** 1 to 5; halves are normal (a median of runs). */
  level: number | null;
  signal: R1StructuredSignal | null;
  signalWord: string | null;
  criteria: string | null;
  confirmed: boolean;
  result: StructuredCheckResult | null;
  liveGate: string | null;
  rationale: string | null;
  evidence: StructuredEvidenceView[];
  followUps: number | null;
  depthPlanned: string | null;
  depthUsed: string | null;
  flags: string[];
  /** Staff only: undefined when the API did not send it. */
  weightBps?: number | null;
  requirements?: string;
  passRule?: string;
  question?: string;
  levels?: StructuredLevelView[];
  /** The general level texts stand in (the topic has none of its own, or they are out of date). */
  levelsGeneral?: boolean;
}

export interface StructuredSectionView {
  id: string | null;
  title: string | null;
  /** Staff only. */
  goal?: string;
  topics: StructuredTopicView[];
}

export interface StructuredReviewView {
  botName: string | null;
  botVersion: number | null;
  roleName: string | null;
  state: StructuredState;
  outcome: string | null;
  recommendation: R1Recommendation | null;
  verdictWord: string | null;
  overall: number | null;
  reasons: Array<{ code: string; text: string }>;
  coverage: { rated: number; scored: number; eligible: number; answered: number; pct: number | null } | null;
  warnings: string[];
  mustHaves: StructuredTopicView[];
  sections: StructuredSectionView[];
  skipped: Array<{ id: string; title: string; status: string }>;
  audit: Array<{ turnIndex: number; flags: string[] }>;
  auditNote: string | null;
}

type Loose = Record<string, unknown>;

const looseRecord = (value: unknown): Loose | null =>
  typeof value === 'object' && value !== null && !Array.isArray(value) ? (value as Loose) : null;
const looseList = (value: unknown): unknown[] => (Array.isArray(value) ? value : []);
const looseText = (value: unknown): string | null => (typeof value === 'string' && value.trim() !== '' ? value : null);
const looseNumber = (value: unknown): number | null => (typeof value === 'number' && Number.isFinite(value) ? value : null);
const looseTurn = (value: unknown): number | null => {
  const n = looseNumber(value);
  return n !== null && Number.isSafeInteger(n) && n >= 0 ? n : null;
};
const looseCodes = (value: unknown, max: number): string[] =>
  looseList(value).filter((item): item is string => typeof item === 'string' && /^[a-z][a-z0-9_]{0,40}$/.test(item)).slice(0, max);

const STATES: ReadonlySet<string> = new Set(['pending', 'withheld', 'verdict', 'cut_short', 'not_scored']);
const isSignal = (value: unknown): value is R1StructuredSignal => typeof value === 'string' && (STRUCTURED_SIGNALS as readonly string[]).includes(value);
const recommendationOf = (value: unknown): R1Recommendation | null =>
  value === 'advance' || value === 'hold' || value === 'reject' ? value : null;
const checkResultOf = (value: unknown): StructuredCheckResult | null =>
  value === 'passed' || value === 'not_met' || value === 'not_clear' ? value : null;

function evidenceOf(value: unknown): StructuredEvidenceView[] {
  return looseList(value).flatMap((item) => {
    const entry = looseRecord(item);
    const turnIndex = looseTurn(entry?.turn_index);
    const quote = looseText(entry?.quote);
    return entry && turnIndex !== null && quote ? [{ turnIndex, quote, outsideTopic: entry.outside_topic === true }] : [];
  });
}

function topicOf(value: unknown, shared: boolean): StructuredTopicView | null {
  const raw = looseRecord(value);
  const id = looseText(raw?.topic_id);
  if (!raw || !id) return null;
  const signal = isSignal(raw.signal) ? raw.signal : null;
  const level = looseNumber(raw.level);
  const topic: StructuredTopicView = {
    id,
    title: looseText(raw.title) ?? '',
    kind: looseText(raw.kind),
    status: looseText(raw.status),
    rated: raw.rated === true,
    level: level !== null && level >= 1 && level <= 5 ? level : null,
    signal,
    signalWord: looseText(raw.signal_word) ?? (signal ? SIGNAL_WORDS[signal] : null),
    criteria: looseText(raw.criteria),
    confirmed: raw.confirmed === true,
    result: checkResultOf(raw.result),
    liveGate: looseText(raw.live_gate),
    rationale: looseText(raw.rationale),
    evidence: evidenceOf(raw.evidence),
    followUps: looseNumber(raw.follow_ups),
    depthPlanned: looseText(raw.depth_planned),
    depthUsed: looseText(raw.depth_used),
    flags: looseCodes(raw.flags, 12),
  };
  // Staff only: kept undefined when absent, so a shared viewer's page draws none of it. A shared viewer
  // never gets them here, whatever the API sent (m11: the page filters too).
  if (shared) return topic;
  if ('weight_bps' in raw) topic.weightBps = looseNumber(raw.weight_bps);
  if (typeof raw.requirements === 'string') topic.requirements = raw.requirements;
  if (typeof raw.pass_rule === 'string') topic.passRule = raw.pass_rule;
  if (typeof raw.question === 'string') topic.question = raw.question;
  const levels = looseRecord(raw.levels);
  if (levels) {
    topic.levels = STRUCTURED_SIGNALS.flatMap((key) => {
      const text = looseText(levels[key]);
      return text ? [{ signal: key, word: SIGNAL_WORDS[key], text }] : [];
    });
    topic.levelsGeneral = raw.levels_source === 'general';
  }
  return topic;
}

const topicsOf = (value: unknown, shared: boolean): StructuredTopicView[] =>
  looseList(value).map((item) => topicOf(item, shared)).filter((topic): topic is StructuredTopicView => topic !== null);

/** Warnings a shared viewer is never shown: integrity results are for staff (the Integrity tab is staff-only). */
const STAFF_ONLY_WARNINGS: ReadonlySet<string> = new Set(['integrity_incomplete']);

/**
 * The review's `structured` block, or null when there is none (every role-play round). `shared`: the
 * reader is a shared viewer, who never gets a question, requirement, pass rule, level text, weight,
 * section goal or integrity warning, even when the API sends one.
 */
export function readStructuredReview(value: unknown, options: { shared?: boolean } = {}): StructuredReviewView | null {
  const shared = options.shared === true;
  const raw = looseRecord(value);
  if (!raw) return null;
  const bot = looseRecord(raw.bot);
  const state = typeof raw.state === 'string' && STATES.has(raw.state) ? (raw.state as StructuredState) : 'pending';
  const recommendation = recommendationOf(raw.recommendation ?? raw.verdict);
  const coverage = looseRecord(raw.coverage);
  const sections = looseList(raw.sections).flatMap((item): StructuredSectionView[] => {
    const section = looseRecord(item);
    if (!section) return [];
    const view: StructuredSectionView = {
      id: looseText(section.section_id ?? section.id),
      title: looseText(section.title),
      topics: topicsOf(section.topics, shared),
    };
    if (!shared && typeof section.goal === 'string') view.goal = section.goal;
    return [view];
  });
  return {
    botName: looseText(bot?.name),
    botVersion: looseNumber(bot?.version),
    roleName: looseText(raw.role_name),
    state: state === 'verdict' && recommendation === null ? 'not_scored' : state,
    outcome: looseText(raw.outcome),
    recommendation: state === 'verdict' ? recommendation : null,
    verdictWord: state === 'verdict' && recommendation ? looseText(raw.verdict_word) ?? RECOMMENDATION_LABELS[recommendation] : null,
    overall: state === 'verdict' ? looseNumber(raw.overall) : null,
    reasons: looseList(raw.reasons).flatMap((item) => {
      const reason = looseRecord(item);
      const text = looseText(reason?.text);
      return reason && text ? [{ code: typeof reason.code === 'string' ? reason.code : '', text }] : [];
    }),
    coverage: coverage
      ? {
          rated: looseNumber(coverage.rated) ?? 0,
          scored: looseNumber(coverage.scored) ?? 0,
          eligible: looseNumber(coverage.eligible) ?? 0,
          answered: looseNumber(coverage.answered) ?? 0,
          pct: looseNumber(coverage.pct),
        }
      : null,
    warnings: looseCodes(raw.warnings, 12).filter((code) => !shared || !STAFF_ONLY_WARNINGS.has(code)),
    mustHaves: topicsOf(raw.must_haves ?? raw.must_have_checks, shared),
    sections,
    skipped: looseList(raw.skipped).flatMap((item) => {
      const entry = looseRecord(item);
      const id = looseText(entry?.topic_id);
      const status = looseText(entry?.status);
      return entry && id && status ? [{ id, title: looseText(entry.title) ?? '', status }] : [];
    }),
    audit: looseList(raw.audit ?? raw.speech_flags).flatMap((item) => {
      const entry = looseRecord(item);
      const turnIndex = looseTurn(entry?.turn_index);
      const flags = looseCodes(entry?.flags, 8);
      return entry && turnIndex !== null && flags.length > 0 ? [{ turnIndex, flags }] : [];
    }),
    auditNote: looseText(raw.audit_note),
  };
}

/** The verdict a structured result shows, as the review's verdict block draws one. Null with no verdict. */
export function structuredVerdictOf(view: Pick<StructuredReviewView, 'state' | 'recommendation' | 'verdictWord' | 'overall'>): R1Verdict | null {
  if (view.state !== 'verdict' || !view.recommendation) return null;
  return {
    word: view.verdictWord ?? RECOMMENDATION_LABELS[view.recommendation],
    mark: VERDICT_MARK[view.recommendation],
    overall: view.overall,
  };
}

/** The headline of a structured result with no verdict. */
export function structuredNoVerdictSentence(view: Pick<StructuredReviewView, 'state' | 'outcome'>): string {
  if (view.state === 'cut_short') return STRUCTURED_CUT_SHORT_SENTENCE;
  if (view.outcome === 'no_candidate_speech') return 'Not scored: the candidate said too little to rate.';
  if (view.outcome === 'scoring_failed') return 'Not scored: scoring could not be completed.';
  // Any other outcome: no claim about why. The API's own reasons, when it sends any, follow as details.
  return 'Not scored.';
}

/** A reason the API wrote that only repeats the headline above it (the cut-short sentence). */
export function reasonRepeatsHeadline(text: string, headline: string): boolean {
  const plain = (value: string) => value.trim().replace(/[.\s]+$/u, '').toLowerCase();
  return plain(text) === plain(headline);
}

/** "8 of 10 rated topics have a rating", or null when nothing is rated. */
export function structuredCoverageSentence(coverage: StructuredReviewView['coverage']): string | null {
  if (!coverage || coverage.rated <= 0) return null;
  const figure = coverage.pct === null ? '' : ` (${Math.round(coverage.pct)}%)`;
  return `${coverage.scored} of ${coverage.rated} rated ${coverage.rated === 1 ? 'topic has' : 'topics have'} a rating${figure}.`;
}

const KIND_WORDS: Readonly<Record<string, string>> = {
  competency: 'Competency',
  criteria: 'Yes/no criteria',
  open_ended: 'Open-ended',
};

/** A topic's kind in words, or null for a kind this page does not know. */
export function structuredKindWords(kind: string | null): string | null {
  return kind ? KIND_WORDS[kind] ?? null : null;
}

const STATUS_WORDS: Readonly<Record<string, string>> = {
  covered: 'Answered',
  partial: 'Partly answered',
  declined: 'Declined to answer',
  unanswered: 'Not answered',
  skipped_time: 'Not asked: the interview reached its time limit',
  skipped_gate: 'Not asked: a must-have check was not met',
  not_reached: 'Not asked: the interview ended first',
  ended_early: 'The interview ended during this topic',
};

const SKIPPED_STATUSES: ReadonlySet<string> = new Set(['skipped_time', 'skipped_gate', 'not_reached']);

/** A topic's status in words; null for no status, a neutral sentence for one this page does not know. */
export function structuredStatusWords(status: string | null): string | null {
  if (!status) return null;
  return STATUS_WORDS[status] ?? 'Status not known';
}

/** The topic was never asked (time, a failed must-have check, or the interview ended first). */
export function structuredTopicNotAsked(status: string | null): boolean {
  return status !== null && SKIPPED_STATUSES.has(status);
}

const CHECK_RESULT_WORDS: Readonly<Record<StructuredCheckResult, string>> = {
  passed: 'Passed',
  not_met: 'Not met',
  not_clear: 'Not clear',
};

export function structuredCheckWords(result: StructuredCheckResult): string {
  return CHECK_RESULT_WORDS[result];
}

const LIVE_GATE_WORDS: Readonly<Record<string, StructuredCheckResult>> = {
  pass: 'passed',
  fail: 'not_met',
  unclear: 'not_clear',
};

/** What Lexy decided on a must-have check during the call, or null when she did not decide. */
export function structuredLiveGate(liveGate: string | null): StructuredCheckResult | null {
  return liveGate ? LIVE_GATE_WORDS[liveGate] ?? null : null;
}

/** A yes/no topic's reading: a not-met counts only when the candidate confirmed it. */
export function structuredCriteriaResult(criteria: string | null, confirmed: boolean): StructuredCheckResult | null {
  if (criteria === 'met') return 'passed';
  if (criteria === 'not_met') return confirmed ? 'not_met' : 'not_clear';
  if (criteria === 'unclear') return 'not_clear';
  return null;
}

const DEPTH_WORDS: Readonly<Record<string, string>> = {
  minimal: 'Light',
  probing: 'Probing',
  deep_dive: 'Deep',
};

/** "2 follow-ups, Probing (planned Deep)", or null when nothing is known. */
export function structuredFollowUpWords(topic: Pick<StructuredTopicView, 'followUps' | 'depthPlanned' | 'depthUsed'>): string | null {
  const used = topic.depthUsed ? DEPTH_WORDS[topic.depthUsed] ?? null : null;
  const planned = topic.depthPlanned ? DEPTH_WORDS[topic.depthPlanned] ?? null : null;
  const parts: string[] = [];
  if (topic.followUps !== null) parts.push(`${topic.followUps} ${topic.followUps === 1 ? 'follow-up' : 'follow-ups'}`);
  if (used) parts.push(planned && planned !== used ? `${used} depth (planned ${planned})` : `${used} depth`);
  else if (planned) parts.push(`${planned} depth planned`);
  return parts.length > 0 ? parts.join(', ') : null;
}

const TOPIC_FLAG_WORDS: Readonly<Record<string, string>> = {
  judge_fallback: 'Lexy could not judge an answer in time and used a standard follow-up.',
  not_understood: 'The candidate did not understand the question at first.',
  injection_attempt: 'An answer tried to give Lexy instructions.',
  time_cut: 'Cut off by the time limit.',
  candidate_question: 'The candidate asked a question here.',
  held_turns: 'Some answers came during a pause and were not rated.',
  reply_lost: 'One of Lexy’s replies did not reach the candidate.',
  window_trimmed: 'Only part of a long answer was rated.',
  no_ledger: 'Rated from the transcript alone.',
  runs_disagree: 'The scoring runs disagreed on this topic.',
};

/** A topic flag in words; one this page does not know reads as a neutral sentence. */
export function structuredFlagWords(flag: string): string {
  return TOPIC_FLAG_WORDS[flag] ?? 'Something here needs a second look.';
}

const WARNING_WORDS: Readonly<Record<string, string>> = {
  runs_disagree: 'The scoring runs disagreed.',
  integrity_incomplete: 'Some answers were left out of scoring after an integrity check.',
  ledger_missing: 'Lexy’s record of the topics was not saved, so topics were placed from the transcript alone.',
  ledger_not_final: 'Lexy’s record of the topics was not complete when it was scored.',
};

/**
 * The warnings above a structured result, in words. `lexy_audit` is drawn on its own, with links to the
 * turns, so it is not repeated here; a code this page does not know reads as a neutral sentence.
 */
export function structuredWarningSentences(warnings: readonly string[]): string[] {
  const sentences: string[] = [];
  for (const code of warnings) {
    if (code === 'lexy_audit') continue;
    const sentence = WARNING_WORDS[code] ?? 'Another check needs a second look.';
    if (!sentences.includes(sentence)) sentences.push(sentence);
  }
  return sentences;
}

const AUDIT_FLAG_WORDS: Readonly<Record<string, string>> = {
  pay: 'pay',
  dates: 'dates',
  promise: 'a promise',
  scoring: 'how answers are rated',
  praise: 'praise',
  company_assertion: 'the terms of the job',
  instruction: 'an instruction',
};

/** "pay and dates": what an audited turn may have touched on. */
export function structuredAuditWords(flags: readonly string[]): string {
  const words = [...new Set(flags.map((flag) => AUDIT_FLAG_WORDS[flag] ?? 'something to check'))];
  if (words.length <= 1) return words[0] ?? 'something to check';
  return `${words.slice(0, -1).join(', ')} and ${words[words.length - 1]}`;
}

/** "Strong yes, 4.5 of 5": a signal said in words, the level included when there is one. */
export function structuredSignalSentence(topic: Pick<StructuredTopicView, 'signalWord' | 'level'>): string | null {
  if (!topic.signalWord) return null;
  return topic.level === null ? topic.signalWord : `${topic.signalWord}, ${formatLevel(topic.level)} of 5`;
}

/** 4, or 3.5: a median of runs keeps its half. */
export function formatLevel(level: number): string {
  return Number.isInteger(level) ? String(level) : level.toFixed(1);
}
