/**
 * R1 (WebRTC sales role-play) presentation rules for the HR surfaces.
 *
 * Pure functions only: every word HR reads about an R1 round, an availability
 * state or an API refusal is decided here, so the components stay layout and
 * the rules stay testable. The API speaks in machine codes (`r1_paused`,
 * `retake_not_allowed`); this module is the one place they become sentences.
 *
 * Invariants worth knowing before editing:
 *  - A round is LIVE while it is `invited` or `in_progress`. The database
 *    allows only one live round per candidate, so the UI never offers Send
 *    beside one.
 *  - Send is not offered again once a candidate has USED an attempt: a round
 *    that COMPLETED, or one that EXPIRED or was CANCELLED with a counted
 *    attempt (a granted retake the candidate never took, or a call cancelled
 *    mid-way). Another round would hand the candidate two fresh attempts
 *    outside the "one retake, granted by HR" rule (plan D1), and the server
 *    does not stop it, so this is the only guard. Rounds that never counted an
 *    attempt (an unused link that expired or was cancelled) do not block.
 *  - A round action (reissue, cancel, retake) is offered to an admin or an
 *    interviewer, on every round, because that is who the API lets act on it;
 *    a viewer would get a 403 for every click.
 *  - Availability is a hint. `ready` does not promise a send will succeed;
 *    the capacity RPC decides, and its refusals are mapped here too.
 *  - A Meet round (`channel: 'meet'`, 0142) has no candidate link: the
 *    candidate joins the Google Meet from the calendar invite, whether it was
 *    booked on the public booking link or scheduled in Ashby. So it is never
 *    offered a reissue (the database refuses one) and its words never talk of
 *    a link of its own (naming the public booking link, where it is booked, is
 *    fine).
 *    Only exactly `'meet'` counts: a round without `channel` (an older API;
 *    the staff round and queue reads always send `'meet'` or `'browser'`),
 *    null, `'browser'` or a value this page does not know reads as a browser
 *    round, unchanged.
 */
import type {
  R1AvailabilityState,
  R1BotSuggestion,
  R1Recommendation,
  R1Round,
  R1RoundStatus,
  R1RuntimeStatus,
  R1SendInput,
  R1Settings,
  R1SettingsPatch,
  R1SettingsResponse,
  R1ShownResult,
  R1UsageResponse,
} from './r1-types';
import { RECOMMENDATION_LABELS } from './recommendation-labels';
import { hasFullAccess } from './roles';
import type { MembershipRole } from '../types';
import { r1OwnStatus, r1OwnStatusLine } from './r1-own-status';

/** The link lifetime the API sets on send, reissue and retake (plan decision 9). */
export const R1_LINK_VALID_HOURS = 72;

/* ── Rounds ───────────────────────────────────────────────────────── */

export const R1_STATUS_LABEL: Readonly<Record<R1RoundStatus, string>> = {
  invited: 'Link sent',
  in_progress: 'In progress',
  completed: 'Completed',
  expired: 'Expired',
  cancelled: 'Cancelled',
};

export type R1Tone = 'neutral' | 'moving' | 'ready' | 'closed';

/** A round is a process state, so it takes a status family (design/Tag.tsx). */
export const R1_STATUS_TONE: Readonly<Record<R1RoundStatus, R1Tone>> = {
  invited: 'moving',
  in_progress: 'moving',
  completed: 'ready',
  expired: 'closed',
  cancelled: 'closed',
};

export function r1StatusLabel(status: string): string {
  return (R1_STATUS_LABEL as Readonly<Record<string, string>>)[status] ?? status;
}

export function r1StatusTone(status: string): R1Tone {
  return (R1_STATUS_TONE as Readonly<Record<string, R1Tone>>)[status] ?? 'neutral';
}

export const R1_RECOMMENDATION_LABEL: Readonly<Record<R1Recommendation, string>> =
  RECOMMENDATION_LABELS;

/** A round's result while an appeal blocks decision use: the Review tab's own sentence, not new copy. */
export const R1_RESULT_WITHHELD = 'Scorecards are suppressed while an appeal is under review.';

/** What a round's result reads as on a list, the candidate header and the R1 tab. */
export interface R1RoundResultView {
  recommendation: R1Recommendation | null;
  overall: number | null;
  /** A check failed or the scoring runs did not fully agree: the verdict stands, with warnings. */
  hasWarnings: boolean;
  /** Below the floor of qualifying candidate role-play turns: never scored. */
  notEnoughRoleplay: boolean;
}

/**
 * The round's result, from the API's `result` (owner 2026-11-26 / 2026-12-02: every scored interview shows
 * its verdict, a failed check is a warning; an older round whose verdict a failed check withheld shows it by
 * display only). An older API sends no `result`, and then the round's own columns are the result, as before.
 */
export function r1RoundResultView(
  round: Pick<R1Round, 'recommendation' | 'overall'> & { result?: R1ShownResult | null },
): R1RoundResultView {
  const result = round.result;
  if (result?.state === 'verdict' && result.recommendation) {
    // A structured interview's verdict is read as its word, never a number (design v3, m15).
    const overall = result.structured === true ? null : result.overall;
    return { recommendation: result.recommendation, overall, hasWarnings: result.has_warnings, notEnoughRoleplay: false };
  }
  if (result?.state === 'not_enough_roleplay') {
    return { recommendation: null, overall: null, hasWarnings: false, notEnoughRoleplay: true };
  }
  return { recommendation: round.recommendation, overall: round.overall, hasWarnings: false, notEnoughRoleplay: false };
}

/** The round `r1ResultLine` speaks for, so the page can print that line in its verdict's family. */
export function r1ResultRound(rounds: readonly R1Round[]): R1Round | null {
  const round = rounds.find((item) => r1RoundResultView(item).recommendation !== null && item.is_staff_dry_run !== true);
  return round && round.scores_withheld !== true ? round : null;
}

/**
 * The line under the phone score in the candidate header, from the newest round with a result (the
 * rounds arrive newest first). Null when there is none, or while the result is withheld.
 *
 * A result is a recommendation (`r1RoundResultView`): every scored interview has one, a failed check
 * only adds a warning, and a role-play too short to score has none. A staff dry run promises no
 * decision use, so its result is never the candidate's.
 *
 * The R1 interview's own status follows when it is a decision (0156, `lib/r1-own-status.ts`): "· R1 status:
 * Selected". It is R1's, never the candidate's screening status, and is always said that way.
 */
export function r1ResultLine(rounds: readonly R1Round[]): string | null {
  const round = r1ResultRound(rounds);
  if (!round) return null;
  const view = r1RoundResultView(round);
  if (!view.recommendation) return null;
  const figure = view.overall === null ? '' : ` ${Math.round(view.overall)}`;
  const warnings = view.hasWarnings ? ', with warnings' : '';
  const own = r1OwnStatusLine(r1OwnStatus(round));
  // A structured interview is not a role-play: it says so in its own words. A role-play line is unchanged.
  const lead = isStructuredRound(round) ? 'R1 interview' : 'R1 role-play';
  return `${lead}: ${R1_RECOMMENDATION_LABEL[view.recommendation]}${figure} (AI${warnings})${own ? ` · ${own}` : ''}`;
}

/**
 * Whether a round is a structured interview (design v3): it names its interview bot, or its result says
 * so. Every role-play round has neither, so it reads exactly as before.
 */
export function isStructuredRound(round: { bot?: unknown; result?: Pick<R1ShownResult, 'structured'> | null }): boolean {
  return (typeof round.bot === 'object' && round.bot !== null) || round.result?.structured === true;
}

export function isLiveRound(round: Pick<R1Round, 'status'>): boolean {
  return round.status === 'invited' || round.status === 'in_progress';
}

/**
 * Whether a live round's link has passed its expiry. The stored status does not catch up (no job writes
 * `expired` yet), so this is what the candidate's own page and the queue's views go by.
 */
export function linkLapsed(round: Pick<R1Round, 'status'> & { expires_at: string | null }, nowMs: number): boolean {
  return isLiveRound(round) && round.expires_at !== null && Date.parse(round.expires_at) <= nowMs;
}

/**
 * Whether the candidate joins this round through Google Meet. Only exactly `'meet'` says so: the field is
 * absent until the API sends it, and anything else reads as a browser round.
 */
export function isMeetRound(round: { channel?: string | null }): boolean {
  return round.channel === 'meet';
}

/**
 * Reissue replaces the link, which only exists while nothing has started. A Meet round has no link to
 * replace, and the database refuses its reissue.
 */
export function canReissue(round: Pick<R1Round, 'status' | 'channel'>): boolean {
  return round.status === 'invited' && !isMeetRound(round);
}

/** The words before a live round's expiry: a browser round's link lapses, a Meet round just closes. */
export function openUntilLead(round: { channel?: string | null }): string {
  return isMeetRound(round) ? 'Open until' : 'Link valid until';
}

/** Cancelling is possible while the round is live; it releases the reserved minutes. */
export function canCancel(round: Pick<R1Round, 'status'>): boolean {
  return isLiveRound(round);
}

/**
 * The server grants a retake only for a completed round with exactly one
 * counted attempt and one left. Mirrors `r1_transition_round('grant-retake')`;
 * the server stays the authority and answers `retake_not_allowed` otherwise.
 */
export function canGrantRetake(
  round: Pick<R1Round, 'status' | 'attempts_allowed' | 'attempts_counted'>,
): boolean {
  return (
    round.status === 'completed' &&
    round.attempts_counted === 1 &&
    round.attempts_allowed > 1
  );
}

export type R1SendGate =
  | { kind: 'open' }
  | { kind: 'live'; round: R1Round }
  | { kind: 'completed'; round: R1Round }
  | { kind: 'attempt_used'; round: R1Round };

/**
 * What the Send control may do, given the candidate's rounds (newest first or
 * not). A live round wins; then a completed one; then a round that ended
 * without completing but did count an attempt.
 */
export function sendGate(rounds: readonly R1Round[]): R1SendGate {
  const live = rounds.find(isLiveRound);
  if (live) return { kind: 'live', round: live };
  const completed = rounds.find((round) => round.status === 'completed');
  if (completed) return { kind: 'completed', round: completed };
  const used = rounds.find((round) => round.attempts_counted > 0);
  if (used) return { kind: 'attempt_used', round: used };
  return { kind: 'open' };
}

/** Why Send is not offered, in words; null when it is (or a live round says it all). */
export function sendGateNotice(gate: R1SendGate): string | null {
  if (gate.kind === 'completed') {
    return (
      'This candidate has completed R1, so a new link cannot be sent. If a retake is owed, ' +
      'grant it from the round below.'
    );
  }
  if (gate.kind === 'attempt_used') {
    return (
      'This candidate has already used an R1 attempt, so a new link cannot be sent. A retake ' +
      'is granted once, from a completed round.'
    );
  }
  return null;
}

/**
 * Whether this person may act on this round. Mirrors the API's `roundAccess`:
 * an admin or an interviewer, whoever sent the round. A viewer never. The round
 * and the person stay in the question, though today only the role answers it.
 */
export function canActOnRound(
  _round: Pick<R1Round, 'created_by'>,
  role: MembershipRole,
  _userId: string | null,
): boolean {
  return hasFullAccess(role);
}

/** "Attempt 1 of 2" is wrong while none has started; say what is true. */
export function attemptsLabel(
  round: Pick<R1Round, 'attempts_allowed' | 'attempts_counted'>,
): string {
  const used = Math.max(0, round.attempts_counted);
  const allowed = Math.max(used, round.attempts_allowed);
  return `${used} of ${allowed} attempts used`;
}

/* ── Availability ─────────────────────────────────────────────────── */

export interface R1AvailabilityCopy {
  title: string;
  detail: string;
}

export const R1_AVAILABILITY_COPY: Readonly<
  Record<Exclude<R1AvailabilityState, 'ready'>, R1AvailabilityCopy>
> = {
  not_deployed: {
    title: 'R1 is not live on this server yet',
    detail:
      'The server is not running R1, so no R1 links can be sent. This is a deployment ' +
      'setting; R1 settings cannot change it.',
  },
  disabled: {
    title: 'R1 is switched off',
    detail: 'No new R1 links can be sent. An admin can switch R1 on in R1 settings.',
  },
  paused: {
    title: 'R1 is paused',
    detail: 'Sending is blocked while R1 is paused. An admin can resume it in R1 settings.',
  },
  capacity_exhausted: {
    title: 'This month’s R1 allowance is used up',
    detail:
      'There is no room left for another R1 link this month, counting the links already ' +
      'sent. It reopens when the allowance is raised, an unused link is cancelled or ' +
      'expires, or the month rolls over.',
  },
  role_not_configured: {
    title: 'R1 is not set up yet',
    detail: 'The Sales Program Advisor role has not been created. Ask an admin to finish setup.',
  },
  config_invalid: {
    title: 'R1 is off because of a configuration problem',
    detail: 'The server has an invalid R1 setting, so R1 is off. Ask an admin to check it.',
  },
};

/** States whose fix is in R1 settings, so an admin is offered the way there. */
export function availabilityFixableInSettings(state: R1AvailabilityState): boolean {
  return state === 'disabled' || state === 'paused' || state === 'capacity_exhausted';
}

/* ── API refusals, in words ───────────────────────────────────────── */

const SHARED_ERRORS: Readonly<Record<string, string>> = {
  r1_disabled: 'R1 is switched off, so nothing was changed.',
  r1_paused: 'R1 is paused, so nothing was changed.',
  r1_capacity_exhausted: 'This month’s R1 allowance is used up.',
  r1_role_not_configured: 'The Sales Program Advisor role has not been set up yet.',
  role_not_configured: 'The Sales Program Advisor role has not been set up yet.',
  access_denied: 'You do not have access to this candidate’s R1.',
  'Insufficient permissions': 'Your role cannot do this.',
  not_found: 'That candidate or round no longer exists.',
  service_unavailable: 'R1 is temporarily unavailable. Try again in a moment.',
};

const SEND_ERRORS: Readonly<Record<string, string>> = {
  ...SHARED_ERRORS,
  india_location_attestation_required: 'Confirm the candidate is located in India first.',
  decision_use_blocked:
    'Decision use is blocked for this candidate (for example, an open appeal), so R1 cannot ' +
    'be sent.',
  round_active: 'An R1 link is already out for this candidate.',
  phone_engagement_active:
    'A phone screening is in progress or scheduled for this candidate. Finish or cancel it first.',
  phone_assessment_pending:
    'The candidate’s phone screening is still being scored. Try again shortly.',
  candidate_ineligible: 'This candidate is not eligible for R1.',
  candidate_ownership_conflict: 'Another recruiter has just claimed this candidate.',
  // Structured Lexy bots: the interview chosen in the send dialog could not be used.
  bot_not_found: 'That interview no longer exists. Choose another interview and try again.',
  bot_archived: 'That interview has been archived. Choose another interview and try again.',
  bot_not_live: 'That interview is not live. Choose another interview and try again.',
};

const ROUND_ERRORS: Readonly<Record<string, string>> = {
  ...SHARED_ERRORS,
  retake_not_allowed:
    'A retake can be granted once, after the first attempt has finished and was counted.',
  round_transition_conflict:
    'This round changed while you were looking at it. It has been refreshed; try again.',
};

export type R1ErrorKind = 'send' | 'round';

/** Words for an `ApiError.message` (the API puts its machine code there). */
export function r1ErrorMessage(code: string, kind: R1ErrorKind): string {
  const table = kind === 'send' ? SEND_ERRORS : ROUND_ERRORS;
  const known = table[code];
  if (known) return known;
  return kind === 'send'
    ? 'R1 could not be sent. Try again, or ask an admin if it keeps failing.'
    : 'That change could not be made. Try again, or ask an admin if it keeps failing.';
}

/**
 * Refusals that mean "the availability this card showed is out of date".
 * The card re-reads availability on these instead of leaving a live button
 * that is known to fail.
 */
export function isAvailabilityRefusal(code: string): boolean {
  return (
    code === 'r1_disabled' ||
    code === 'r1_paused' ||
    code === 'r1_capacity_exhausted' ||
    code === 'r1_role_not_configured' ||
    code === 'role_not_configured'
  );
}

/* ── The send dialog's interview (structured Lexy bots) ───────────── */

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/**
 * `GET /api/r1-bots/suggest` as the send dialog reads it. Anything it does not understand reads as no
 * suggestion, so the dialog falls back to the mock call, today's send.
 */
export function readR1BotSuggestion(value: unknown): R1BotSuggestion {
  const body = typeof value === 'object' && value !== null ? (value as Record<string, unknown>) : {};
  const reason = typeof body.reason === 'string' ? body.reason : 'unknown';
  const raw = typeof body.bot === 'object' && body.bot !== null ? (body.bot as Record<string, unknown>) : null;
  const id = typeof raw?.id === 'string' && UUID.test(raw.id) ? raw.id : null;
  const name = typeof raw?.name === 'string' && raw.name.trim() !== '' ? raw.name.trim() : null;
  const version = typeof raw?.version === 'number' && Number.isInteger(raw.version) ? raw.version : null;
  return { bot: id && name ? { id, name, version } : null, reason };
}

/**
 * Whether a send that named an interview bot was created as the mock call instead. The 201 answer carries
 * `bot: {id, name}` only when the round was tied to the bot it named; any other answer to such a send (no
 * `bot`, a null one, or another bot) means the mock call was made. A send that named no bot never reads it.
 */
export function r1SendFellBackToMockCall(sentBotId: string | null, created: unknown): boolean {
  if (!sentBotId) return false;
  const bot = typeof created === 'object' && created !== null ? (created as { bot?: unknown }).bot : undefined;
  const id = typeof bot === 'object' && bot !== null ? (bot as { id?: unknown }).id : undefined;
  return id !== sentBotId;
}

/** The name of the bot a 201 answer says the round was made with, else the name the dialog already has. */
export function r1SentBotName(created: unknown, known: string): string {
  const bot = typeof created === 'object' && created !== null ? (created as { bot?: unknown }).bot : undefined;
  const name = typeof bot === 'object' && bot !== null ? (bot as { name?: unknown }).name : undefined;
  return typeof name === 'string' && name.trim() !== '' ? name.trim() : known;
}

/** What the card says after a send that named a bot but was created as the mock call. */
export function r1MockCallInsteadMessage(botName: string): string {
  return `R1 link created, but as the mock call role-play: the “${botName}” interview could not be used. ` +
    'Copy it now: it is shown once.';
}

/** What the card says after a send that was made with the bot it named. */
export function r1BotSentMessage(botName: string): string {
  return `R1 link created for the “${botName}” interview. Copy it now: it is shown once.`;
}

/**
 * The body of a send. The mock call (`botId` empty) sends exactly today's body; a chosen interview bot
 * adds only its id.
 */
export function r1SendBody(botId: string): R1SendInput {
  return botId !== '' && UUID.test(botId) ? { india_location_attested: true, r1_bot_id: botId } : { india_location_attested: true };
}

/* ── Admin settings form ──────────────────────────────────────────── */

/** The editable fields, as the strings a form holds. */
export interface R1SettingsDraft {
  enabled: boolean;
  paused: boolean;
  auto_status_enabled: boolean;
  monthly_cap_minutes: string;
  pause_line_minutes: string;
  advance_threshold: string;
  hold_threshold: string;
  /** Live R1 interviews at once (0131); an older API without the column reads as 1. */
  max_concurrent_sessions: string;
}

export type R1SettingsDraftErrors = Partial<Record<keyof R1SettingsDraft, string>>;

export function draftFromSettings(settings: R1Settings): R1SettingsDraft {
  return {
    enabled: settings.enabled,
    paused: settings.paused,
    auto_status_enabled: settings.auto_status_enabled,
    monthly_cap_minutes: String(settings.monthly_cap_minutes),
    pause_line_minutes: String(settings.pause_line_minutes),
    advance_threshold: String(settings.advance_threshold),
    hold_threshold: String(settings.hold_threshold),
    max_concurrent_sessions: String(savedConcurrency(settings)),
  };
}

/** The most live R1 interviews the setting may name (0131's CHECK, mirrored by the API). */
export const R1_MAX_CONCURRENT_SESSIONS = 15;

/** The saved limit; an older API that does not return the column means the 0128 rule, 1. */
function savedConcurrency(settings: R1Settings): number {
  const value = Number(settings.max_concurrent_sessions ?? 1);
  return Number.isInteger(value) && value >= 1 ? value : 1;
}

/** A whole number 1..15, as the server accepts it. */
function parseConcurrency(text: string): number | null {
  const trimmed = text.trim();
  if (!/^\d{1,2}$/.test(trimmed)) return null;
  const value = Number(trimmed);
  return value >= 1 && value <= R1_MAX_CONCURRENT_SESSIONS ? value : null;
}

/**
 * Carry a draft across a change of the saved row that the draft's owner did
 * not make (another admin saved, or the dashboard-reading form did). A field
 * the person has not touched follows the server; a field they edited keeps
 * their edit. Without this the form turns "dirty" on the other admin's change
 * and the next Save would send it back, silently undoing it (for example
 * lifting a deploy-safety pause).
 */
export function rebaseDraft(
  draft: R1SettingsDraft,
  previous: R1Settings,
  next: R1Settings,
): R1SettingsDraft {
  const before = draftFromSettings(previous);
  const after = draftFromSettings(next);
  const rebased: R1SettingsDraft = { ...draft };
  for (const key of Object.keys(draft) as Array<keyof R1SettingsDraft>) {
    if (draft[key] === before[key]) {
      (rebased as unknown as Record<string, unknown>)[key] = after[key];
    }
  }
  return rebased;
}

/** Whole, positive minutes. Mirrors the server's `validInt`. */
function parsePositiveInteger(text: string): number | null {
  const trimmed = text.trim();
  if (!/^\d+$/.test(trimmed)) return null;
  const value = Number(trimmed);
  return Number.isSafeInteger(value) && value > 0 ? value : null;
}

/** 0-100, up to two decimals (the column is `numeric(5,2)`). */
function parseScore(text: string): number | null {
  const trimmed = text.trim();
  if (!/^\d{1,3}(\.\d{1,2})?$/.test(trimmed)) return null;
  const value = Number(trimmed);
  return value >= 0 && value <= 100 ? value : null;
}

/** Non-negative minutes, up to two decimals (the column is `numeric(10,2)`). */
export function parseDashboardMinutes(text: string): number | null {
  const trimmed = text.trim();
  if (!/^\d{1,8}(\.\d{1,2})?$/.test(trimmed)) return null;
  return Number(trimmed);
}

/**
 * `saved`, when given, adds the pool check the server makes: raising the interview limit above 1
 * past the browser worker machines it reported (`browser_worker_pool_size`) is refused here too,
 * so the person is told before a request. An unchanged value is never re-checked, so a pool that
 * shrank under a saved limit does not block saving the other fields. Without `saved` (or with an
 * unknown pool) only the range is checked and the server stays the authority.
 */
export function validateSettingsDraft(
  draft: R1SettingsDraft,
  saved?: R1SettingsResponse,
): R1SettingsDraftErrors {
  const errors: R1SettingsDraftErrors = {};
  const concurrency = parseConcurrency(draft.max_concurrent_sessions);
  const pool = saved?.browser_worker_pool_size;
  if (concurrency === null) {
    errors.max_concurrent_sessions = `Enter a whole number from 1 to ${R1_MAX_CONCURRENT_SESSIONS}.`;
  } else if (
    saved
    && typeof pool === 'number'
    && concurrency > 1
    && concurrency > pool
    && concurrency !== savedConcurrency(saved)
  ) {
    errors.max_concurrent_sessions = pool <= 1
      ? `${pool === 1 ? 'Only 1 interview machine is' : 'No interview machines are'} registered, ` +
        'so R1 runs one interview at a time.'
      : `Only ${pool} interview machines are registered, so R1 can run at most ${pool} ` +
        'interviews at a time.';
  }
  if (parsePositiveInteger(draft.monthly_cap_minutes) === null) {
    errors.monthly_cap_minutes = 'Enter a whole number of minutes, 1 or more.';
  }
  if (parsePositiveInteger(draft.pause_line_minutes) === null) {
    errors.pause_line_minutes = 'Enter a whole number of minutes, 1 or more.';
  }
  const advance = parseScore(draft.advance_threshold);
  const hold = parseScore(draft.hold_threshold);
  if (advance === null) {
    errors.advance_threshold = 'Enter a score from 0 to 100, with at most two decimals.';
  }
  if (hold === null) {
    errors.hold_threshold = 'Enter a score from 0 to 100, with at most two decimals.';
  }
  if (advance !== null && hold !== null && hold > advance) {
    errors.hold_threshold = 'The Borderline score cannot be above the Select score.';
  }
  return errors;
}

/**
 * Only the fields that differ from what the server last said, so two admins
 * editing different fields never overwrite each other. A draft that does not
 * validate yields an empty patch: callers validate first.
 */
export function settingsPatch(draft: R1SettingsDraft, saved: R1Settings): R1SettingsPatch {
  if (Object.keys(validateSettingsDraft(draft)).length > 0) return {};
  const patch: R1SettingsPatch = {};
  if (draft.enabled !== saved.enabled) patch.enabled = draft.enabled;
  if (draft.paused !== saved.paused) patch.paused = draft.paused;
  if (draft.auto_status_enabled !== saved.auto_status_enabled) {
    patch.auto_status_enabled = draft.auto_status_enabled;
  }
  const cap = parsePositiveInteger(draft.monthly_cap_minutes);
  if (cap !== null && cap !== Number(saved.monthly_cap_minutes)) patch.monthly_cap_minutes = cap;
  const line = parsePositiveInteger(draft.pause_line_minutes);
  if (line !== null && line !== Number(saved.pause_line_minutes)) patch.pause_line_minutes = line;
  const advance = parseScore(draft.advance_threshold);
  if (advance !== null && advance !== Number(saved.advance_threshold)) {
    patch.advance_threshold = advance;
  }
  const hold = parseScore(draft.hold_threshold);
  if (hold !== null && hold !== Number(saved.hold_threshold)) patch.hold_threshold = hold;
  const concurrency = parseConcurrency(draft.max_concurrent_sessions);
  // Compared with 1 when an older API sent no column, so its draft ('1') sends nothing.
  if (concurrency !== null && concurrency !== savedConcurrency(saved)) {
    patch.max_concurrent_sessions = concurrency;
  }
  return patch;
}

/**
 * The settings that change real behaviour and so ask for a second click. `saved` tells a raise of
 * the interview limit from a cut; without it any limit above 1 counts as a raise.
 */
export function needsConfirmation(patch: R1SettingsPatch, saved?: R1Settings): string[] {
  const reasons: string[] = [];
  const before = saved ? savedConcurrency(saved) : 1;
  if (patch.max_concurrent_sessions !== undefined && patch.max_concurrent_sessions > before) {
    // Lowering only refuses new starts until enough interviews end, so it needs no second click.
    reasons.push(
      `let up to ${patch.max_concurrent_sessions} R1 interviews run at the same time (now ` +
        `${before}), each on its own interview machine`,
    );
  }
  if (patch.enabled === true) reasons.push('switch R1 on, so HR can send candidate links');
  if (patch.auto_status_enabled === true) {
    reasons.push(
      'let R1 set its own interview status automatically (Selected now, Rejected after a 24-hour window ' +
        'HR can cancel); it never changes the candidate’s screening status',
    );
  }
  if (patch.auto_status_enabled === false) reasons.push('stop R1 setting its own interview status');
  if (patch.enabled === false) reasons.push('switch R1 off, which blocks new sends and starts');
  // Unpausing is the step an operator takes after a deploy-safety pause, so it is
  // never one stray click away from taking effect.
  if (patch.paused === false) {
    reasons.push('resume R1, so new sends and interview starts are allowed');
  }
  return reasons;
}

/* ── Usage, for Mission Control ───────────────────────────────────── */

/**
 * The capacity figures come from the API, which reads the 0119 capacity
 * snapshot that Send and admission also use (see `R1UsageResponse`): the
 * monthly cap is the R1 ALLOCATION, checked against R1's own committed minutes
 * in both LiveKit targets, and the pause line belongs to the shared Cloud pool,
 * which gates sends only on the cloud target. This module only displays them,
 * so a figure here can never disagree with what a send does.
 */
type UsageFigures = Pick<
  R1UsageResponse,
  'monthly_cap_minutes' | 'minutes_reserved' | 'committed_minutes'
>;

/** The R1 allocation: the monthly cap. The pause line is the Cloud pool's, not R1's. */
export function r1Ceiling(usage: Pick<UsageFigures, 'monthly_cap_minutes'>): number {
  return usage.monthly_cap_minutes;
}

/** Minutes of the allocation neither used by R1 nor held by links already sent (never negative). */
export function r1FreeMinutes(
  usage: Pick<UsageFigures, 'monthly_cap_minutes' | 'committed_minutes'>,
): number {
  return Math.max(0, r1Ceiling(usage) - usage.committed_minutes);
}

/** The part of the committed minutes that is R1's own use, before held links. */
export function r1UsedMinutes(
  usage: Pick<UsageFigures, 'minutes_reserved' | 'committed_minutes'>,
): number {
  return Math.max(0, usage.committed_minutes - usage.minutes_reserved);
}

/**
 * True when the shared pool's pause line gates sends (the cloud target, Mode B).
 * On the self-hosted r1 target (Mode A) the pool figures are informational. An
 * API that does not say is read as gating, the cautious reading.
 */
export function poolGatesSends(usage: Pick<R1UsageResponse, 'pool_check_applies'>): boolean {
  return usage.pool_check_applies !== false;
}

/**
 * True when the LiveKit dashboard reading was taken in an earlier UTC month
 * than `monthStart` (`YYYY-MM-01`, the API's current month). The capacity
 * guard adds the reading in EVERY month until a new one is recorded, so an old
 * month-to-date figure keeps blocking sends. No reading is not stale.
 */
export function isReadingStale(readAt: string | null, monthStart: string): boolean {
  if (!readAt) return false;
  const when = new Date(readAt);
  if (Number.isNaN(when.getTime())) return false;
  return when.toISOString().slice(0, 7) < monthStart.slice(0, 7);
}

/** `YYYY-MM-01` for the UTC month of `now`, as the API names its month. */
export function currentMonthStart(now: Date = new Date()): string {
  return `${now.toISOString().slice(0, 7)}-01`;
}

/** "September 2026" for a reading's UTC month. */
export function readingMonthLabel(readAt: string): string {
  return new Date(readAt).toLocaleDateString('en-IN', {
    month: 'long',
    year: 'numeric',
    timeZone: 'UTC',
  });
}

export type UsageTone = 'neutral' | 'info' | 'success' | 'warning' | 'danger';

/**
 * Alert bands from the plan (§3.3), as a share of the line. From 75% it wants a
 * second look, and the middle band claims nothing. A rate is never crimson, which
 * means a fault on our side, and using the pool is not "underway".
 */
export function usageTone(percent: number | null): Extract<UsageTone, 'neutral' | 'success' | 'warning'> {
  if (percent === null) return 'neutral';
  if (percent >= 75) return 'warning';
  if (percent >= 60) return 'neutral';
  return 'success';
}

/** Whole-number percentage of `part` in `whole`, or null when there is no whole. */
export function percentOf(part: number, whole: number): number | null {
  if (!(whole > 0) || !Number.isFinite(part)) return null;
  return Math.max(0, Math.round((part / whole) * 100));
}

export function formatMinutes(value: number): string {
  return Math.round(value).toLocaleString('en-IN');
}

/** A dashboard reading is typed in with decimals, so show it back exactly. */
export function formatReading(value: number): string {
  return value.toLocaleString('en-IN', { maximumFractionDigits: 2 });
}

/* ── Run state, for Mission Control and the settings page ─────────── */

export interface R1RunState {
  label: 'On' | 'Paused' | 'Off' | 'Off at the API' | 'Configuration error';
  tone: UsageTone;
  detail: string;
}

/**
 * R1 takes sends only when BOTH switches agree: the API process's own
 * `R1_ENABLED` (the routes check it first) and the database switch the admin
 * edits (the capacity RPCs check it). Saying "On" while either is off would
 * send an operator hunting for a problem that is not where they look.
 */
export function r1RunState(
  settings: Pick<R1Settings, 'enabled' | 'paused' | 'auto_status_enabled'>,
  runtime: R1RuntimeStatus | undefined,
): R1RunState {
  const auto = settings.auto_status_enabled
    ? 'Automatic R1 status is on.'
    : 'Automatic R1 status is off.';
  if (runtime?.status === 'invalid') {
    return {
      label: 'Configuration error',
      tone: 'danger',
      detail: 'The API has an invalid R1 setting, so R1 is off. Check R1_ENABLED.',
    };
  }
  if (runtime && !runtime.enabled) {
    return {
      label: 'Off at the API',
      tone: 'warning',
      detail: 'R1_ENABLED is not "true" on the API, so the database switch has no effect yet.',
    };
  }
  if (!settings.enabled) {
    return { label: 'Off', tone: 'neutral', detail: `Switched off in R1 settings. ${auto}` };
  }
  if (settings.paused) {
    return { label: 'Paused', tone: 'warning', detail: `New sends are blocked. ${auto}` };
  }
  return { label: 'On', tone: 'success', detail: auto };
}
