/**
 * Truthful status helpers for the TA/HR workspace.
 *
 * Status vocabularies come from the DB CHECK constraints (0001/0006):
 *   - candidates.status:  new | queued | screening | screened | advanced | rejected
 *   - call_sessions.status: created | waiting | in_progress | completed |
 *                           failed | cancelled | expired
 *
 * Unknown statuses are rendered through `humanizeEnum` ("custom_state" →
 * "Custom state") with a neutral tone: the same words, never an invented
 * label. Callers keep the raw value in `title` where an operator may quote it.
 */

import type { StatusTone } from '../design/StatusBadge';
import { markFamilyTone, type MarkTone } from '../design/tones';
import type { Candidate } from '../../types';
import { humanizeEnum } from '../../lib/humanize';
import { formatDateTime } from '../../lib/datetime';
import { engagementStateTerm } from '../phone-calendar/phoneVocabulary';
import { candidateStatusKeyParts } from './status-key';

/**
 * Human label for a candidate status KEY (fallback: the raw value).
 *
 * Besides the stored `candidates.status` vocabulary this names the seven
 * DISPLAY keys `candidateDisplayStatus` derives from a finished phone cycle
 * (`abandoned_no_answer`, `abandoned_hung_up`, `phone_failed`,
 * `screening_abandoned`, `wrong_number`, `opted_out`, `phone_cancelled`). Those are never stored on
 * the candidate; they exist so the list, its filters and its counts can name
 * what actually happened.
 */
export function candidateStatusLabel(status: string | null | undefined): string {
  if (typeof status !== 'string' && status != null) return 'New';
  switch (status ?? 'new') {
    case 'new':
      return 'New';
    case 'queued':
      // Owner, 2026-12-16: "change the wording queued to in process".
      return 'In process';
    case 'screening':
      return 'Screening';
    case 'screened':
      return 'Screened';
    case 'advanced':
      return 'Advanced';
    case 'rejected':
      return 'Rejected';
    case 'consent_declined':
      return 'Consent declined';
    case 'abandoned_no_answer':
      // Owner, 2026-12-16: "abandoned no answer is replaced by the word no response".
      return 'No response';
    case 'abandoned_hung_up':
      // 0195: the candidate hung up before consent on the last three calls in a row.
      return 'Abandoned: hung up';
    case 'phone_failed':
      return 'Phone screen failed';
    case 'screening_abandoned':
      // 0125 (M013 D1). Neutral on WHO dropped: the evidence reason (no
      // question answered / cut off on our side) is the detail line.
      return 'Abandoned: dropped before screening';
    case 'wrong_number':
      return 'Wrong number';
    case 'opted_out':
      return 'Opted out';
    case 'phone_cancelled':
      return 'Phone screen cancelled';
    case 'stage_conflict':
      // The routing work's key: never called, because the application moved between New Lead and Hello Christy.
      return 'Not called: moved between New Lead and Hello Christy';
    default:
      return humanizeEnum((status ?? 'new').trim()) || 'New';
  }
}

/**
 * What each status means, as one step of one family (components/design/tones.ts).
 * The one place a status gets a colour: a badge takes the family, a bar the step.
 *
 * `screening` is the deep underway step: the voice hue means the candidate's voice
 * and nothing else. `abandoned_no_answer`, `abandoned_hung_up` and `wrong_number` are
 * unresolved because nobody on our side failed. `screening_abandoned` is unresolved because it can go
 * either way: the candidate may have dropped, or `infra_interrupted` may say the call
 * was cut off on our side, and its detail line says which. So one reason code of an
 * olive status IS our fault, a question docs/design/logsheet-colour-decision-2026-11-06.md
 * puts to the owner. Only `phone_failed` is crimson.
 * An outcome the candidate or the team chose is closed: ended, with no judgement
 * implied. Fourteen keys cannot all differ, so `opted_out` and `phone_cancelled` share
 * a step: on a bar a 2px gap and a labelled chip with its count keep them apart.
 */
const CANDIDATE_STATUS_MARK = new Map<string, MarkTone>([
  ['new', 'moving-light'],
  ['queued', 'moving'],
  ['screening', 'moving-deep'],
  ['screened', 'ready-light'],
  ['advanced', 'ready'],
  ['rejected', 'closed'],
  ['consent_declined', 'closed-light'],
  ['opted_out', 'closed-light'],
  ['phone_cancelled', 'closed-light'],
  ['abandoned_no_answer', 'unresolved'],
  ['abandoned_hung_up', 'unresolved'],
  ['wrong_number', 'unresolved'],
  ['screening_abandoned', 'unresolved-light'],
  ['phone_failed', 'danger'],
  ['stage_conflict', 'closed-light'],
]);

/** The step a status is drawn with on a bar. Anything unknown invents no meaning. */
export function candidateStatusMark(status: string | null | undefined): MarkTone {
  return CANDIDATE_STATUS_MARK.get(status ?? '') ?? 'neutral';
}

/** The tone of a status's badge: its family, in the wash, text shade and dot. */
export function candidateStatusTone(status: string | null | undefined): StatusTone {
  return markFamilyTone(candidateStatusMark(status));
}

/* ── Display status: the stored status plus what the phone screen did ──
 *
 * `candidates.status` stays `queued` for the whole of a phone cycle: no phone
 * transition writes it except completion (`screened`) and the consent route
 * (`consent_declined`). So a candidate dialled five times, or one whose cycle
 * ended with no answer, read exactly like one never dialled. The list and
 * detail endpoints now carry `dial_count` and the latest cycle's
 * `phone_state`; this is the ONE place they are turned into a status, used by
 * every surface that shows or counts one (list badge, filters, counts, bar,
 * next action, dashboard funnel and figures, detail header and overview).
 */

/*
 * The key itself (settled statuses, the terminal phone keys and the 0125
 * `failed/screening_abandoned` split) lives in ./status-key.ts, ONE module the
 * API's list read model compiles too (a byte-identical copy, pinned by a test),
 * so the key a stored count is grouped by is the key this page computes.
 */

export type CandidateDisplayInput = { status: string | null | undefined } & Partial<
  Pick<Candidate, 'dial_count' | 'phone_state' | 'phone_state_reason' | 'last_dialed_at'>
> & {
  /**
   * The latest assessment's evidence reason (C3), when the caller has it
   * (the detail page does; the list does not). Only read for
   * `screening_abandoned`, whose detail line then says WHY in words.
   */
  evidence_reason?: string | null;
};

/**
 * Why a cycle was abandoned before screening, in words: the C3 evidence
 * reason of the assessment that triggered the 0125 relabel. Neutral on
 * blame beyond what the evidence states. '' when unknown.
 */
export function screeningAbandonedEvidenceWords(reason: string | null | undefined): string {
  switch (reason) {
    case 'no_candidate_speech':
      return 'No screening question was answered';
    case 'infra_interrupted':
      return 'The call was cut off on our side before screening began';
    default:
      return '';
  }
}

export interface CandidateDisplayStatus {
  /** Filter / count / next-action key (a stored status or a display key). */
  key: string;
  /** Badge text, e.g. "In process (dialed 3)". */
  label: string;
  tone: StatusTone;
  /** Operator tooltip: the raw status, phone state, reason and last dial. */
  title: string;
  /**
   * The same phone facts as `title`, minus the raw status, as plain words
   * for VISIBLE secondary text (a meta line, or sr-only text in a table row),
   * so keyboard, touch and screen-reader users are not limited to a hover
   * tooltip. Empty when there is nothing to add to the badge.
   */
  detail: string;
  /**
   * The phone progress was reported UNKNOWN (`dial_count: null`) on a status
   * phone data could have changed, so the badge may be showing the stored
   * status where the phone cycle says otherwise. Pages surface this once.
   */
  phoneUnknown: boolean;
}

/**
 * What the dial count means, in words. It sums every cycle (a rescreen does
 * not reset it) and every call that rang, a reconnect after a drop included,
 * so it is NOT the per-cycle no-answer counter of the dialing SOP.
 */
function dialCountPhrase(dials: number): string {
  return `Phone rang ${dials} ${dials === 1 ? 'time' : 'times'} (all cycles, incl. reconnects)`;
}

/**
 * A live or just-finished cycle on a candidate still shown as queued: the
 * badge keeps the stored words (the owner's decision), and this says what the
 * phone is doing right now, so "Queued (dialed 1)" is never read as "still
 * waiting to be called" while the call is happening or awaiting its score.
 */
const PHONE_IN_PROGRESS_DETAIL: Readonly<Record<string, string>> = {
  dialing: 'Calling now',
  in_call: 'On a call now',
  reconnecting: 'Reconnecting a dropped call',
  completed: 'Call completed, awaiting score',
};

/**
 * Reasons that say what the queue does next. The reason stays on the row until the next dial, so they are true
 * only while the row waits for one: a finished call never reads as "another try is due".
 */
const QUEUE_REASONS: ReadonlySet<string> = new Set([
  'same_day_retry_due', 'call_now', 'callback_deferred_in_call', 'appointment_missed', 'appointment_lost', 'appointment_window_restored',
]);
function queueReasonIsOver(state: string | null, reason: string | null | undefined): boolean {
  return typeof reason === 'string' && QUEUE_REASONS.has(reason) && state !== null && state !== 'eligible' && state !== 'awaiting_retry';
}

/** Reached dials, or null when unknown (absent, null or malformed). */
function knownDialCount(value: unknown): number | null {
  return typeof value === 'number' && Number.isInteger(value) && value >= 0 ? value : null;
}

/**
 * The status a recruiter sees for a candidate.
 *
 * 1. A settled stored status (screened / advanced / rejected /
 *    consent_declined) wins unchanged.
 * 2. Otherwise a terminal phone state other than `completed` becomes its own
 *    key ("Abandoned: no answer", "Phone screen failed", "Wrong number",
 *    "Opted out", "Phone screen cancelled"). `failed` with the 0125 reason
 *    `screening_abandoned` is "Abandoned: dropped before screening".
 * 3. Otherwise the stored status.
 * 4. A stored, unsettled key ("Queued", "Screening", ...) gains "(dialed N)"
 *    when N > 0 calls reached the phone. A terminal phone key keeps its own
 *    words ("Abandoned: no answer"); its count is in `detail` / `title`.
 *    `dial_count` null / absent means UNKNOWN (the read failed, or an older
 *    payload), and 0 means never dialled: both show the plain label, so an
 *    unknown count never reads as a confident "Queued (dialed 0)". An
 *    explicit null additionally sets `phoneUnknown` and says so in `title`.
 */
export function candidateDisplayStatus(c: CandidateDisplayInput): CandidateDisplayStatus {
  const { key, raw, settled, phoneKey } = candidateStatusKeyParts(c);
  const phoneState = typeof c.phone_state === 'string' ? c.phone_state : null;

  const dials = knownDialCount(c.dial_count);
  const base = candidateStatusLabel(key);
  const label = !settled && !phoneKey && dials !== null && dials > 0 ? `${base} (dialed ${dials})` : base;
  const phoneUnknown = !settled && c.dial_count === null;

  const abandoned = phoneKey === 'screening_abandoned';
  // The reason's words, unless the badge already says them (the
  // `screening_abandoned` badge IS its reason); that key says the evidence
  // reason instead, when the caller has it.
  const reason = abandoned
    ? screeningAbandonedEvidenceWords(c.evidence_reason)
    : queueReasonIsOver(phoneState, c.phone_state_reason) ? '' : engagementReasonLabel(c.phone_state_reason);
  // The phone cycle's own words, unless the badge already says them.
  const phoneStateWords = phoneState && !phoneKey
    ? PHONE_IN_PROGRESS_DETAIL[phoneState] ?? `Phone cycle – ${engagementStateTerm(phoneState).label}`
    : null;
  const phoneFacts = [
    phoneStateWords,
    reason || null,
    dials !== null && dials > 0 ? dialCountPhrase(dials) : null,
    c.last_dialed_at ? `Last dialed ${formatDateTime(c.last_dialed_at)}` : null,
  ].filter((part): part is string => Boolean(part));

  const title = [
    `Status: ${typeof c.status === 'string' && c.status.trim() ? c.status : raw}`,
    ...phoneFacts,
    phoneUnknown ? 'Phone progress unavailable: showing the stored status' : null,
  ]
    .filter(Boolean)
    .join(' · ');

  return {
    key,
    label,
    tone: candidateStatusTone(key),
    title,
    detail: settled ? '' : phoneFacts.join(' · '),
    phoneUnknown,
  };
}

/**
 * True when any of these candidates' phone progress came back unknown on a
 * status it could have changed: the page then says, once, that some statuses
 * may be the stored value rather than the phone outcome (a failed phone read
 * must not silently reclassify "Abandoned: no answer" as "Queued").
 */
export function anyPhoneProgressUnknown(candidates: ReadonlyArray<CandidateDisplayInput>): boolean {
  return candidates.some((c) => candidateDisplayStatus(c).phoneUnknown);
}

/** The filter / count key of `candidateDisplayStatus`, on its own. */
export function candidateStatusKey(c: CandidateDisplayInput): string {
  return candidateDisplayStatus(c).key;
}

/** Human label for a session status (fallback: the raw value). */
export function sessionStatusLabel(status: string | null | undefined): string {
  if (typeof status !== 'string' && status != null) return '—';
  switch (status) {
    case 'created':
      return 'Created';
    case 'waiting':
      return 'Waiting';
    case 'in_progress':
      return 'In progress';
    case 'completed':
      return 'Completed';
    case 'failed':
      return 'Failed';
    case 'cancelled':
      return 'Cancelled';
    case 'expired':
      return 'Expired';
    case 'abandoned':
      return 'Abandoned';
    case 'deleted':
      return 'Deleted';
    default:
      return humanizeEnum(status) || '—';
  }
}

/* ── Phone call attempts ─────────────────────────────────────────────
 *
 * The words a recruiter reads for one dial. The vocabularies are the closed
 * CHECK allowlists on `phone_call_attempts` (0042, extended by 0043, 0095 and 0114;
 * mirrored in app/api/src/lib/phone-screening/vocabulary.ts). The OUTCOME is
 * what a recruiter acts on, so it is the word shown; the attempt STATE is
 * only shown while no outcome has been recorded yet (a dial in flight).
 */

const ATTEMPT_OUTCOME_LABELS: Readonly<Record<string, string>> = {
  completed: 'Screening completed',
  // A conversation that started and then dropped. Carries a reconnect grant.
  disconnected: 'Dropped mid-call',
  no_answer: 'No answer',
  busy: 'Line busy',
  voicemail: 'Voicemail',
  // The candidate refused. Terminal: they are never dialled again.
  declined: 'Declined',
  wrong_number: 'Wrong number',
  opt_out: 'Opted out',
  // The carrier refused the call before it rang (sip originate rejected).
  provider_error: "Couldn't connect",
  window_closed: 'Calling window closed',
  cancelled: 'Cancelled',
  // 0043: answered, then hung up BEFORE the recording notice was delivered.
  // There was no conversation yet, so this is not "dropped mid-call".
  abandoned_pre_disclosure: 'Hung up before the recording notice',
  // 0095: OUR consent gate failed (malformed RPC, classifier error). Not the
  // candidate declining: they are owed the call and it is retried.
  consent_failed: 'Consent check failed on our side',
  // 0114: the candidate asked mid-call to be called back and no slot could be
  // booked. Not a screening and not a drop: they are redialled next day.
  callback_deferred: 'Asked to be called back later',
  // Values the offline e2e fixtures use for the same situations. Harmless in
  // production (the allowlist never produces them) and they keep the fixture
  // screenshots in plain words. `dropped_at_gate` is a call that ended at the
  // identity / recording-consent gate, before screening questions began.
  answered: 'Answered',
  dropped_at_gate: 'Dropped at the consent check',
};

const ATTEMPT_STATE_LABELS: Readonly<Record<string, string>> = {
  admitted: 'Dialling',
  ringing: 'Ringing',
  answered_unclassified: 'Answered',
  human: 'Answered',
  machine: 'Answering machine',
  ended: 'Ended',
  // `abandoned` is split by `abandon_reason` (0083) in attemptOutcomeLabel:
  // only an infra defer was never placed; a lease reclaim (reason NULL) was a
  // real call, usually answered, that our side lost mid-call.
  abandoned: 'Call interrupted',
  completed: 'Completed',
};

/**
 * What happened on one dial, in a recruiter's words (humanized floor).
 *
 * An `abandoned` attempt with no outcome reads "Not placed" ONLY when its
 * `abandon_reason` is 'infra_deferred' (no carrier was contacted). Every
 * other abandoned attempt, including a missing reason, is a lease reclaim:
 * the call was placed and then interrupted, so it never claims "Not placed"
 * beside a call that may have a recording.
 */
export function attemptOutcomeLabel(
  outcome: string | null | undefined,
  state: string | null | undefined,
  abandonReason?: string | null,
): string {
  if (outcome) return humanizeEnum(outcome, ATTEMPT_OUTCOME_LABELS);
  if (state === 'abandoned' && abandonReason === 'infra_deferred') return 'Not placed';
  return humanizeEnum(state, ATTEMPT_STATE_LABELS) || 'Unknown';
}

/** The raw pair, for `title`: what an operator quotes to engineering. */
export function attemptRawStatus(
  outcome: string | null | undefined,
  state: string | null | undefined,
  abandonReason?: string | null,
): string {
  return [
    state ? `state: ${state}` : null,
    abandonReason ? `abandon_reason: ${abandonReason}` : null,
    outcome ? `outcome: ${outcome}` : null,
  ]
    .filter(Boolean)
    .join(' · ');
}

/* ── Phone engagement state reasons ─────────────────────────────────
 *
 * `phone_engagements.state_reason`: WHY a screening cycle is in its state.
 * Not a closed CHECK (the event-derived cancel reasons are written as the
 * event type with its dot replaced), so unknown values fall through to
 * `humanizeEnum`. The vocabulary mirrors PHONE_OUTCOME_MIGRATION_REASONS in
 * app/api/src/lib/phone-screening/budget.ts plus 0114's late-score reason.
 */

const ENGAGEMENT_REASON_LABELS: Readonly<Record<string, string>> = {
  no_answer_budget_exhausted: 'No answer after every attempt',
  reconnect_budget_exhausted: 'Dropped too many times',
  provider_budget_exhausted: 'Could not connect after every attempt',
  window_closed: 'Waiting for the next calling window',
  assessment_aborted: 'Interview ended before it finished',
  wrong_number: 'Wrong number',
  disclosure_refused: 'Declined the recording notice',
  candidate_opt_out: 'Candidate opted out',
  hr_cancelled: 'Cancelled by HR',
  emergency_stop: 'Stopped by the emergency stop',
  ashby_stage_left: 'Left the Ashby stage',
  prereq_lost: 'Prerequisites no longer met',
  stage_conflict: 'Not called: moved between New Lead and Hello Christy',
  abandoned_pre_disclosure: 'Hung up before the recording notice',
  consent_gate_failed: 'Consent check failed on our side',
  // 0114 (C2): the candidate asked mid-call to be called back and no slot
  // could be booked. Redialled at the next day's window, budget untouched.
  callback_deferred_in_call: 'Asked to be called back; redial next day',
  // 0114 (C2): the third such request. The cycle stops rather than deferring
  // for ever.
  callback_deferral_limit: 'Asked to be called back too many times',
  // 0114 (C2): the interview was marked aborted by the stranded sweep, then
  // its score landed. Completed late, with the original end time kept.
  late_score_after_stranded_abort: 'Completed (score arrived late)',
  // 0125 (M013 D1): the call ended before the candidate answered any planned
  // question. Neutral on who dropped; the evidence reason is the detail line.
  screening_abandoned: 'Abandoned: dropped before screening',
  // 0130 (M017): the cycle was cancelled because the wrong person answered an
  // Ashby number nobody had verified. HR verifies the number, then rescreens.
  identity_unconfirmed: 'Wrong person answered the Ashby number',
  // 0168: cancelled — the candidate said no to the opening interest question.
  candidate_not_interested: 'Not interested',
  // 0195: abandoned_no_answer — the candidate hung up before consent on the
  // last three calls in a row, so the cycle stopped redialling.
  pre_consent_hangup_limit: 'Hung up before consent 3 times in a row',
  // 0213: Ashby cancelled Christy's phone screening assessment, so the waiting
  // cycle was stopped. HR can ask for a re-screen to call again.
  cancelled_in_ashby: 'Stopped from Ashby',
  // 0216 (M050): closed by the WhatsApp message before the call. Never called for this cycle.
  whatsapp_not_interested: 'Not interested (WhatsApp)',
  whatsapp_no_reply: 'No reply on WhatsApp',
  whatsapp_undeliverable: 'The WhatsApp message could not be delivered, so Christy did not call.',
  whatsapp_opt_out: 'Stopped on WhatsApp',
  rejected_twice: 'Declined our calls twice',
  // 0199: abandoned_no_answer, the most dials a cycle gets.
  dial_limit_reached: 'Called 3 times, the most we call',
  // Back in the queue, or moved in it.
  same_day_retry_due: 'No answer last time; another try is due',
  call_now: 'Brought forward: a call was asked for',
  candidate_callback_confirmed: 'Asked to be called back; time booked',
  appointment_missed: 'The booked call was not made in time; back in the queue',
  appointment_lost: 'The booked call was lost on our side; back in the queue',
  appointment_window_restored: 'Booked call cancelled when the calling hours changed; back in the queue',
  infra_deferred: 'Call put off by a fault on our side',
  lease_reclaimed: 'Call cut short by a fault on our side',
  // Held before the first call: what is still missing.
  phone_invalid: 'No usable phone number',
  duplicate_application: 'Held: the same person has another application',
  ingestion_not_ready: 'The resume is not ready yet',
  mapping_not_enabled: 'The job or its agent is not switched on in HIKU',
  application_terminal: 'The application is closed',
  identity_mismatch: 'The candidate or the agent does not match the application',
  consent_evidence_missing: 'The application date is missing or not valid',
  consent_not_granted: 'Consent was not given',
  consent_expired: 'Consent has expired',
  consent_subset_missing: 'Consent does not match the current consent text',
  consent_template_inactive: 'The consent text is no longer in use',
};

/** Why a screening cycle is in its state, in a recruiter's words. */
export function engagementReasonLabel(reason: string | null | undefined): string {
  if (typeof reason !== 'string' || reason.trim() === '') return '';
  return humanizeEnum(reason, ENGAGEMENT_REASON_LABELS);
}

/* ── Appeals ─────────────────────────────────────────────────────────
 * `appeal_requests.status` (0015): open → under_review → granted | denied.
 * `category` is the candidate's own choice on the appeal form.
 */

const APPEAL_STATUS_LABELS: Readonly<Record<string, string>> = {
  open: 'Open',
  under_review: 'Under review',
  granted: 'Granted',
  denied: 'Denied',
};

export function appealStatusLabel(status: string | null | undefined): string {
  return humanizeEnum(status, APPEAL_STATUS_LABELS) || 'Unknown';
}

/** Still awaiting a decision, i.e. something a recruiter has to act on. */
export function isAppealPending(status: string | null | undefined): boolean {
  return status === 'open' || status === 'under_review';
}

const APPEAL_CATEGORY_LABELS: Readonly<Record<string, string>> = {
  scoring: 'Scoring appeal',
  recording: 'Recording appeal',
  accessibility: 'Accessibility appeal',
  other: 'Appeal',
};

export function appealCategoryLabel(category: string | null | undefined): string {
  if (!category) return 'Appeal';
  return APPEAL_CATEGORY_LABELS[category] ?? `${humanizeEnum(category)} appeal`;
}

export function sessionStatusTone(status: string | null | undefined): StatusTone {
  switch (status) {
    case 'created':
    case 'waiting':
    case 'in_progress':
      return 'info';
    case 'completed':
      return 'success';
    case 'abandoned':
      return 'warning';
    case 'cancelled':
    case 'expired':
    case 'deleted':
      return 'closed';
    case 'failed':
      return 'danger';
    default:
      return 'neutral';
  }
}

/* ── The Ashby workflow ──────────────────────────────────────────────
 *
 * The one place these four vocabularies get a colour. Both screens that print
 * them read it: the candidate's Ashby card and Ashby Live Jobs. Their words differ
 * ("Writing results back to Ashby", "Writing back to Ashby"), and those stay with
 * each screen, but the same state cannot take two families. An unknown value
 * invents no meaning.
 */

export function ashbyLifecycleTone(lifecycle: string): 'success' | 'info' | 'closed' | 'neutral' {
  switch (lifecycle) {
    case 'completed':
      return 'success';
    case 'imported':
    case 'ready':
    case 'processing':
    case 'writeback_pending':
      return 'info';
    case 'cancelled':
      return 'closed';
    default:
      return 'neutral';
  }
}

export function ashbyIngestionTone(state: string): StatusTone {
  switch (state) {
    case 'ready':
      return 'success';
    case 'failed_review':
      return 'warning';
    case 'cancelled':
      return 'closed';
    case 'queued':
    case 'fetching':
    case 'scanning':
    case 'extracting':
    case 'structuring':
      return 'info';
    default:
      return 'neutral';
  }
}

/**
 * Why an application stopped for good (`withdrawn`, `deleted`, `manual_stage_cancel`).
 * It takes no argument: any terminal state says the application ended, so it is closed
 * whatever it is. Never crimson, because a candidate withdrawing is not a fault on our side.
 */
export function ashbyTerminalTone(): 'closed' {
  return 'closed';
}

/** `pending` is moving: a queued operation, which the worker has. Compare `allowlistStateTone`. */
export function ashbyOperationStateTone(state: string): StatusTone {
  switch (state) {
    case 'succeeded':
      return 'success';
    case 'failed':
      return 'danger';
    case 'blocked':
      return 'warning';
    case 'pending':
    case 'running':
      return 'info';
    case 'cancelled':
      return 'closed';
    default:
      return 'neutral';
  }
}

/** Human-readable duration from seconds (null-safe). */
export function formatDurationSec(seconds: number | null | undefined): string {
  if (seconds == null || Number.isNaN(seconds)) return '—';
  const total = Math.max(0, Math.round(seconds));
  const minutes = Math.floor(total / 60);
  const remaining = total % 60;
  if (minutes === 0) return `${remaining}s`;
  return `${minutes}m ${remaining}s`;
}

/**
 * Count candidates by DISPLAY status (`candidateDisplayStatus`), so these
 * counts agree with the list's badges and filters — only statuses actually
 * present are emitted.
 */
export function candidateStatusCounts(
  candidates: ReadonlyArray<CandidateDisplayInput>,
): Array<{ label: string; value: number }> {
  const counts = new Map<string, number>();
  for (const candidate of candidates) {
    const status = candidateStatusKey(candidate);
    counts.set(status, (counts.get(status) ?? 0) + 1);
  }
  return [...counts.entries()]
    .map(([status, value]) => ({ label: candidateStatusLabel(status), value }))
    .sort((a, b) => b.value - a.value);
}

/** Count sessions by status — only statuses actually present are emitted. */
export function sessionStatusCounts(
  sessions: ReadonlyArray<{ status: string | null | undefined }>,
): Array<{ label: string; value: number; tone: StatusTone }> {
  const counts = new Map<string, number>();
  for (const session of sessions) {
    const status = session.status ?? 'created';
    counts.set(status, (counts.get(status) ?? 0) + 1);
  }
  return [...counts.entries()]
    .map(([status, value]) => ({ label: sessionStatusLabel(status), value, tone: sessionStatusTone(status) }))
    .sort((a, b) => b.value - a.value);
}
