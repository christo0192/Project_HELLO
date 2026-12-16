/**
 * The candidate DISPLAY status key, and the two list facts derived next to it
 * (the date added and the arriving-shell flag).
 *
 * ONE implementation in TWO byte-identical copies, because the API and the web
 * build and deploy separately and neither may import the other's source:
 *   app/web/src/components/talent/status-key.ts  (candidateDisplayStatus, status.ts)
 *   app/api/src/lib/candidate-facts/status-key.ts (the list read model's refresher)
 * candidate-facts-status-key.test.ts (API) fails the moment the two differ by one
 * byte, and both packages test the cases in status-key.cases.json (web folder).
 * Edit one, copy it over the other. No imports, no enums, no parameter
 * properties: it must compile under both packages' settings.
 *
 * The key is what the Filters panel, the pipeline bar and every count group by.
 * 1. A settled stored status (screened / advanced / rejected / consent_declined)
 *    wins unchanged: phone data never overrides a decision.
 * 2. Otherwise a terminal phone state other than `completed` becomes its own key
 *    (abandoned_no_answer, phone_failed, wrong_number, opted_out,
 *    phone_cancelled); `failed` with the 0125 reason `screening_abandoned` is
 *    `screening_abandoned`, `abandoned_no_answer` with the 0195 reason
 *    `pre_consent_hangup_limit` is `abandoned_hung_up`, and `cancelled` with the
 *    0208 reason `stage_conflict` is `stage_conflict` ("Not called: moved between
 *    New Lead and Hello Christy").
 * 3. Otherwise the stored status (trimmed; missing or blank is `new`).
 *
 * The key depends on the phone REASON, and the list sends the reason only to
 * interviewers and admins: a viewer's row has none, so a viewer's key for a
 * `failed/screening_abandoned` cycle is `phone_failed`, and for an
 * `abandoned_no_answer/pre_consent_hangup_limit` cycle `abandoned_no_answer`.
 * The one exception is `stage_conflict` (VIEWER_VISIBLE_PHONE_REASONS): it says
 * nothing about the candidate, and the owner wants everyone to see who was not
 * called because of a stage move, so it is sent to viewers too and their key is
 * `stage_conflict` as well. A viewer's key is the key of
 * `{ ..., phone_state_reason: viewerPhoneStateReason(reason) }`.
 * The read model stores both keys for that reason (`status_key`,
 * `status_key_viewer`).
 */

/** Statuses a person or a score has decided. Phone data never overrides these. */
export const SETTLED_CANDIDATE_STATUSES: ReadonlySet<string> = new Set([
  'screened',
  'advanced',
  'rejected',
  'consent_declined',
]);

/**
 * Terminal engagement states that become their own display key. `completed`
 * is absent on purpose: a completed cycle whose score has not landed keeps
 * the stored status, and the scorer moves it to `screened`.
 */
export const PHONE_TERMINAL_DISPLAY_KEY: Readonly<Record<string, string>> = {
  abandoned_no_answer: 'abandoned_no_answer',
  failed: 'phone_failed',
  wrong_number: 'wrong_number',
  opted_out: 'opted_out',
  cancelled: 'phone_cancelled',
};

/**
 * `failed` is split by its reason. 0125 (M013 D1) relabels a cycle that
 * ended before the candidate answered any planned question as
 * `failed/screening_abandoned`; every other failure reason stays `phone_failed`.
 */
export const PHONE_FAILED_REASON_DISPLAY_KEY: Readonly<Record<string, string>> = {
  screening_abandoned: 'screening_abandoned',
};

/**
 * `abandoned_no_answer` is split by its reason too. 0195 closes a cycle whose
 * candidate hung up before consent on the last three calls in a row as
 * `abandoned_no_answer/pre_consent_hangup_limit` ("Abandoned: hung up"); the
 * no-answer ladder's own reason stays `abandoned_no_answer`.
 */
export const PHONE_ABANDONED_REASON_DISPLAY_KEY: Readonly<Record<string, string>> = {
  pre_consent_hangup_limit: 'abandoned_hung_up',
};

/**
 * `cancelled` is split by its reason too. 0208 (cold / warm routing) closes a
 * cycle whose application moved between New Lead and Hello Christy as
 * `cancelled/stage_conflict`: it was never called and never will be.
 */
export const PHONE_CANCELLED_REASON_DISPLAY_KEY: Readonly<Record<string, string>> = {
  stage_conflict: 'stage_conflict',
};

/**
 * The phone reasons a viewer's row carries as well (every other reason is
 * interviewer and above). Only codes that say nothing about the candidate.
 */
export const VIEWER_VISIBLE_PHONE_REASONS: ReadonlySet<string> = new Set(['stage_conflict']);

/** The reason as a viewer's row carries it: the reason when viewer-visible, otherwise null. */
export function viewerPhoneStateReason(reason: unknown): string | null {
  return typeof reason === 'string' && VIEWER_VISIBLE_PHONE_REASONS.has(reason) ? reason : null;
}

/** The display key of a terminal phone state, or undefined when the state has none. */
export function phoneTerminalDisplayKey(state: string, reason: unknown): string | undefined {
  if (!Object.prototype.hasOwnProperty.call(PHONE_TERMINAL_DISPLAY_KEY, state)) return undefined;
  if (state === 'failed' && typeof reason === 'string'
    && Object.prototype.hasOwnProperty.call(PHONE_FAILED_REASON_DISPLAY_KEY, reason)) {
    return PHONE_FAILED_REASON_DISPLAY_KEY[reason];
  }
  if (state === 'abandoned_no_answer' && typeof reason === 'string'
    && Object.prototype.hasOwnProperty.call(PHONE_ABANDONED_REASON_DISPLAY_KEY, reason)) {
    return PHONE_ABANDONED_REASON_DISPLAY_KEY[reason];
  }
  if (state === 'cancelled' && typeof reason === 'string'
    && Object.prototype.hasOwnProperty.call(PHONE_CANCELLED_REASON_DISPLAY_KEY, reason)) {
    return PHONE_CANCELLED_REASON_DISPLAY_KEY[reason];
  }
  return PHONE_TERMINAL_DISPLAY_KEY[state];
}

/** The stored status as a key: trimmed, and `new` when missing or blank. */
export function rawCandidateStatusKey(status: unknown): string {
  if (typeof status !== 'string') return 'new';
  return status.trim() || 'new';
}

/** What the key is computed from: the stored status and the latest cycle's state and reason. */
export interface CandidateStatusKeyInput {
  status: unknown;
  phone_state?: unknown;
  phone_state_reason?: unknown;
}

/** The key, and the parts `candidateDisplayStatus` builds its label and detail from. */
export interface CandidateStatusKeyParts {
  /** The filter / count key. */
  key: string;
  /** The stored status as a key. */
  raw: string;
  /** The stored status is settled: phone data did not change the key. */
  settled: boolean;
  /** The phone outcome key, when a terminal phone state decided the key. */
  phoneKey: string | undefined;
}

export function candidateStatusKeyParts(c: CandidateStatusKeyInput): CandidateStatusKeyParts {
  const raw = rawCandidateStatusKey(c.status);
  const phoneState = typeof c.phone_state === 'string' ? c.phone_state : null;
  const settled = SETTLED_CANDIDATE_STATUSES.has(raw);
  const phoneKey = !settled && phoneState
    ? phoneTerminalDisplayKey(phoneState, c.phone_state_reason)
    : undefined;
  return { key: phoneKey ?? raw, raw, settled, phoneKey };
}

/** The filter / count key on its own. */
export function candidateStatusKeyOf(c: CandidateStatusKeyInput): string {
  return candidateStatusKeyParts(c).key;
}

/**
 * When the candidate was added: their `created_at`, for EVERY candidate whatever
 * the status, or null when it is not a readable time. The list's Date column
 * shows it and sorts by it (owner, 2026-12-15: "show the date the candidate got
 * added in the hello christy"). The Ashby import creates the candidate when the
 * application enters the Hello Christy stage, so this is that day, except for a
 * re-entry (the day of the last entry) and a late or backlog import (the day it
 * was picked up). The read model stores it in `waiting_since`, the column's 0188
 * name.
 */
export function addedAtOf(createdAt: unknown): string | null {
  return typeof createdAt === 'string' && Number.isFinite(Date.parse(createdAt)) ? createdAt : null;
}

/**
 * A shell still being read: no name yet, and either its resume in progress or a
 * phone intake (which has no resume and stays nameless until the Ashby profile
 * is read).
 */
export function isInFlightShellOf(c: { name?: unknown; resume_review?: unknown; intake_type?: unknown }): boolean {
  if (typeof c.name === 'string' && c.name.trim() !== '') return false;
  return c.resume_review === 'processing' || c.intake_type === 'phone_parsing';
}
