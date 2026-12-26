/**
 * lib/phone-runtime/due-loop.ts — the pass that decides which engagements are
 * OFFERED to admission, and offers them.
 *
 * ── CANDIDACY IS NOT PERMISSION ───────────────────────────────────────
 * This file decides only which rows to put in front of `admit_phone_attempt`.
 * Permission is decided there, under the advisory lock, where the halt switch,
 * the IST window, consent, suppression, the per-IST-day index, the fleet cap
 * and the number's validity are all re-checked together. Nothing below
 * re-implements any of them, because two copies of a gate are two things that
 * can disagree and only one of them is enforced.
 *
 * Three timing rules ARE this file's, because 0042 says so explicitly: the
 * reconnect backoff (`#26`, "a worker clock rather than a database fact"), the
 * moment a scheduled appointment becomes due, and the batch size. Everything
 * else is borrowed.
 *
 * ── THE HALT IS CONSULTED BEFORE ANY WORK, AND FAILS CLOSED ───────────
 * Admission would refuse a halted lane anyway. The pass still asks first, for
 * two reasons: a halted lane should not be minting `call_sessions` rows on the
 * way to a refusal, and an operator who has pulled the switch is entitled to
 * see the loops go quiet rather than keep churning. An unreadable control row
 * is treated as HALTED — the same inversion `0042` chose, and the opposite of
 * the recording lane's fail-open halt, which is deliberate on both sides.
 */

import type {
  PhoneAttemptKind,
  PhoneScreeningConfig,
  PhoneStores,
} from '../phone-screening/index.js';
// TWO VALUE imports from the domain package, and both are shared DEFINITIONS
// rather than conveniences: the single definition of the IST window, so the
// runtime cannot grow a second copy of the effective IST window that drifts
// from admission's, and the closed deferral vocabulary, so the runtime cannot grow
// a second copy of the codes `admitPhoneEngagement` can defer with.
import { istWindowOpen, PHONE_DEFERRAL_CODES } from '../phone-screening/index.js';
// The CLOSED admission vocabulary, imported rather than restated. The whole
// safety of expanding `admission_refused` into per-detail buckets rests on the
// detail being a member of a fixed set; a local copy of that set would be a
// second thing to keep in step with 0042 and the first place it drifted would
// be the moment an unrecognised string reached a health surface.
import { ADMIT_PHONE_ATTEMPT_STATUSES } from '../phone-screening/rpc-contract.js';
import type { DuePhoneEngagement, PhoneRuntimeReader } from './read.js';
import type { PhoneDueGateAnswer } from './due-read.js';
import type { PhoneDueModes } from './config.js';
import { isPacedKind, type PhoneDialPace } from './dial-pace.js';
import type { DialableNumber } from '../../integrations/livekit-phone-dial/dialable-number.js';
// TYPE-ONLY (erased at runtime): the starvation classifier below is checked
// for exhaustiveness against these closed vocabularies at COMPILE time.
import type { PhoneDialRefusal } from '../../integrations/livekit-phone-dial/dial.js';
import type { PhoneDeferralCode } from '../phone-screening/index.js';
import type { AdmitPhoneAttemptStatus } from '../phone-screening/rpc-contract.js';

/** Why a due row was not offered to admission. Stable, sanitized, countable. */
export const PHONE_DUE_SKIPS = [
  // `halted` is deliberately ABSENT. The halted case returns early with an
  // empty `skipped` map, so a code for it here could never be emitted — and a
  // vocabulary entry that nothing can produce reads to an operator as a state
  // that has never occurred rather than one that cannot.
  //
  // ── WHY `unknown_state` BELOW IS NOT THE SAME CASE ─────────────────
  // It looks like one: `listDueEngagements` filters `state` to
  // `PHONE_DUE_STATES` and `dueState()` drops anything else, so
  // `dueAttemptKind` cannot return null for a row the PRODUCTION reader
  // produced, and the count should never leave zero in a healthy fleet.
  //
  // The difference is that `unknown_state` IS emitted — the `kind === null`
  // branch below bumps it — and it is reachable, by any reader whose state
  // filter has drifted from `dueAttemptKind`'s. That is precisely the defect
  // it exists to report, and it is a code defect rather than an operational
  // condition, so it must be countable when it happens. `halted` has no such
  // branch at all: the early return means no code path can reach the map.
  //
  // So the rule is not "delete anything with a zero count" — it is "every
  // member must have a reachable emitter". `unknown_state` has one and
  // `halted` does not, which is why one is listed here and the other is not.
  // A non-zero count means the two lists have drifted apart; see the
  // fail-closed note in `docs/runbooks/phone-runtime.md` §12.
  'not_yet_due',
  'outside_ist_window',
  'candidate_already_offered',
  // 0114 (C8-F): a second engagement on a LINE already offered this pass.
  // One person can sit on several candidate rows (the Ashby house rule
  // creates one row per application), so `candidate_already_offered` alone
  // let one phone ring twice from a single pass. Keyed on the number's
  // digest; the number itself is never emitted.
  'line_already_offered',
  'no_dialable_number',
  'no_session',
  'appointment_not_due',
  // A first call or a re-dial waiting for the minimum gap between ordinary
  // dials (`PHONE_DIAL_MIN_GAP_SEC`, dial-pace.ts). Only while the gap is on.
  'dial_gap_held',
  'unknown_state',
] as const;

export type PhoneDueSkip = (typeof PHONE_DUE_SKIPS)[number];

/** The skip code of a row held by the dial gap. */
export const PHONE_DUE_HELD = 'dial_gap_held' satisfies PhoneDueSkip;

/**
 * The refusal code the dial controller answers when ADMISSION is what said no.
 * Named rather than spelled inline because it is the one refusal whose count
 * key is built rather than copied.
 */
export const PHONE_ADMISSION_REFUSAL = 'admission_refused';

/**
 * The refusal the dial controller answers when the LOCAL PREFLIGHT — not the
 * database — was what said no.
 *
 * `dial.ts` returns it with `detail: admitted.code`, and that code is a
 * `PhoneDeferralCode`. It is the second refusal whose count key is built
 * rather than copied, for exactly the reason `admission_refused` is the first.
 */
export const PHONE_ADMISSION_DEFERRAL = 'admission_deferred';

/**
 * The bucket an unrecognised admission detail collapses into.
 *
 * NOT the detail itself, and that is the entire point. The health surface is
 * published; interpolating an unrecognised string into a key would turn a
 * counter map into a disclosure channel fed by whatever the dial controller —
 * or a future edit of it, or a provider error laundered through it — happened
 * to put in `detail`. A fixed bucket loses one bit of resolution in the case
 * nobody has a name for, and closes the channel in every case.
 */
export const PHONE_UNKNOWN_ADMISSION_DETAIL = 'unknown';

/**
 * Every value `dialPhoneAttempt` can legitimately carry in `detail` alongside
 * `admission_refused`.
 *
 * That is `admit_phone_attempt`'s own status vocabulary minus `ok` — `ok` is
 * never a refusal — plus the one code the controller mints itself when
 * admission answers `ok` WITHOUT the identifiers that make the attempt
 * addressable (`dial.ts`). Frozen, and exported so a test can assert the
 * closure rather than trust it.
 */
export const PHONE_ADMISSION_REFUSAL_DETAILS: readonly string[] = Object.freeze([
  ...ADMIT_PHONE_ATTEMPT_STATUSES.filter((status) => status !== 'ok'),
  'ok_without_attempt',
  // 0063's test-gate wrapper guards, surfaced through the refusal
  // `constraint` (the wrapper's own status is always `halted`). Without
  // these, the gate-specific refusals count as `:unknown` and an operator
  // cannot tell a vanished gate from a genuinely unnameable answer.
  'test_gate_unavailable',
  'test_gate_halt_not_permitted',
  'candidate_mismatch',
]);

const ADMISSION_REFUSAL_DETAILS = new Set<string>(PHONE_ADMISSION_REFUSAL_DETAILS);

/**
 * Every value `dialPhoneAttempt` can legitimately carry in `detail` alongside
 * `admission_deferred`.
 *
 * That is `PhoneDeferralCode`'s whole closed set, IMPORTED rather than
 * restated — the same rule `PHONE_ADMISSION_REFUSAL_DETAILS` follows. A local
 * copy would be a second thing to keep in step with `admission.ts`, and the
 * first place it drifted would be the moment a deferral code this file has
 * never heard of started reporting as `:unknown` on a health surface.
 */
export const PHONE_ADMISSION_DEFERRAL_DETAILS: readonly string[] =
  Object.freeze([...PHONE_DEFERRAL_CODES]);

const ADMISSION_DEFERRAL_DETAILS = new Set<string>(PHONE_ADMISSION_DEFERRAL_DETAILS);

/**
 * The refusals that are EXPANDED by their detail, and the closed vocabulary
 * each one's detail must belong to.
 *
 * A map rather than two branches, so adding a third expanded refusal is one
 * entry and cannot be half-added: the vocabulary and the expansion arrive
 * together or not at all.
 */
const EXPANDED_REFUSAL_DETAILS: ReadonlyMap<string, ReadonlySet<string>> = new Map([
  [PHONE_ADMISSION_REFUSAL, ADMISSION_REFUSAL_DETAILS as ReadonlySet<string>],
  [PHONE_ADMISSION_DEFERRAL, ADMISSION_DEFERRAL_DETAILS as ReadonlySet<string>],
]);

/**
 * The key an outcome is counted under.
 *
 * ── WHY TWO REFUSALS ARE EXPANDED AND THE OTHERS ARE NOT ──────────────
 * `dial.ts` answers with a refusal code plus a `detail`, and for exactly two
 * of the eight refusals the code alone is not an answer:
 *
 *   * `admission_refused` — `window_closed`, `at_capacity`,
 *     `daily_attempt_exists`, `consent_missing`, `suppressed`,
 *     `phone_invalid`, `halt_unreadable` and `ingestion_not_ready` all arrive
 *     under it. Collapsed, they are a single number that cannot tell "the
 *     lane is working and today's quota is spent" from "consent is broken and
 *     nobody is being called".
 *   * `admission_deferred` — the LOCAL preflight's refusal, carrying a
 *     `PhoneDeferralCode`: `cold_start`, `screening_disabled`,
 *     `runtime_disabled`, `dial_mode_off`, `dial_not_allowlisted`,
 *     `window_closed_defer` and `consent_preflight_refused`. Collapsed, an
 *     operator reading `admission_deferred: 3` cannot tell "these three
 *     numbers are not on the live allowlist" from "consent preflight refused
 *     for three candidates" — the same pair of readings, one gate earlier.
 *
 * An earlier revision expanded only the first and asserted in this comment
 * that "every other member of `PHONE_DIAL_REFUSALS` is already distinct on
 * its own". That was false of `admission_deferred`, whose detail was dropped
 * by the early return below, and the false sentence is why nobody looked
 * again. Every OTHER member genuinely is distinct: `runtime_disabled`,
 * `transport_not_configured`, `timeouts_misordered`, `lease_too_short` and
 * `originate_failed` carry no detail at all, and `room_unavailable` carries a
 * reason from a different closed set whose members are not operationally
 * opposite to one another.
 *
 * Both vocabularies stay CLOSED: an unrecognised detail becomes
 * `<refusal>:unknown`, never the string itself.
 */
/**
 * The `phone_due_diag` summary value, composed in ONE place (0094).
 *
 * It lives here rather than inline in `runtime.ts` so the test can drive the
 * exact string production emits. The previous version of that test re-declared
 * the shape and therefore measured a string the logger never saw — which is
 * how the diagnostic came to be silently dropped for its entire life.
 *
 * COUNTS ONLY — no status. With the status inline this value reached 67
 * characters on `candidate_daily_attempt_exists` and was rejected by
 * SAFE_IDENT_RE's 64-char cap; the status is logged on its own line instead,
 * where it is a whole value rather than a substring competing for a budget.
 *
 * Counts are clamped to six digits for two independent reasons, both of which
 * would otherwise null the field: that same cap, and DEFENSE_RE's `\d{10,}`
 * rule, which reads ten consecutive digits as a phone or card number.
 */
export function phoneDueDiagSummary(
  gate: boolean,
  examined: number,
  offered: number,
  dialing: number,
): string {
  const n = diagCount;
  return `gate.${gate ? 1 : 0}:ex${n(examined)}:of${n(offered)}:di${n(dialing)}`;
}

/** A count as both summary lines print it: an integer of at most six digits. */
function diagCount(v: number): string {
  const i = Number.isFinite(v) ? Math.trunc(v) : 0;
  return String(Math.max(0, Math.min(999_999, i)));
}

/** The one line of a pass that held rows for the dial gap. Counts only. */
export function phoneDueHeldSummary(
  gapSec: number,
  held: number,
  offered: number,
  dialing: number,
): string {
  const n = diagCount;
  return `gap.${n(gapSec)}:held.${n(held)}:of${n(offered)}:di${n(dialing)}`;
}

export function phoneRefusalCountKey(refusal: string, detail: string | undefined): string {
  const vocabulary = EXPANDED_REFUSAL_DETAILS.get(refusal);
  if (vocabulary === undefined) return refusal;
  const known = detail !== undefined && vocabulary.has(detail);
  return `${refusal}:${known ? detail : PHONE_UNKNOWN_ADMISSION_DETAIL}`;
}

export interface PhoneDueResult {
  readonly status: 'disabled' | 'halted' | 'ok';
  readonly examined: number;
  readonly offered: number;
  readonly dialing: number;
  readonly skipped: Readonly<Record<string, number>>;
  /** Stable refusal codes from the dial controller, counted. Never a row. */
  readonly refusals: Readonly<Record<string, number>>;
  /**
   * Call now (0214). Present only when the pass was given `listCallNowDue`
   * (the call-now switch on), so a pass without it answers exactly as before.
   * Its offers, dials and refusals are ALSO in the totals above; its skips are
   * only here (never in `skipped`, so the starvation alarm reads today's keys).
   */
  readonly callNow?: PhoneDueCallNowResult;
}

/** Call now (0214): what the urgent reads of one pass did. Integers and codes only. */
export interface PhoneDueCallNowResult {
  /** Urgent reads made (0 when the pass ended before the first). */
  readonly reads: number;
  readonly offered: number;
  readonly dialing: number;
  readonly skipped: Readonly<Record<string, number>>;
  /** True when an urgent read failed: the pass made no more urgent reads. */
  readonly readFailed: boolean;
}

/** Call now (0214): at most this many urgent offers per pass, outside the budget (N7). */
export const PHONE_DUE_CALL_NOW_MAX = 5;

/**
 * Provisioning a session is a WRITE, so it is a port rather than a direct
 * call: a test must be able to prove the pass creates no session when the lane
 * is halted, and that is only observable through a seam.
 */
export interface PhoneSessionPort {
  /**
   * Adopt or create the session this conversation will use, already carrying
   * its deterministic room name and in a state `start_phone_assessment`
   * accepts (`waiting`). Returns null when it could not be provisioned — the
   * engagement is then skipped, never dialled blind.
   */
  ensureSession(input: {
    /**
     * Load-bearing. Adoption resolves a session by CANDIDATE, and a candidate
     * is not unique per engagement — so the port needs to know which
     * engagement is asking in order to refuse a session another one owns.
     */
    engagementId: string;
    candidateId: string;
    roleId: string | null;
    existingSessionId: string | null;
  }): Promise<string | null>;
}

export interface PhoneDialPort {
  /** `dialPhoneAttempt`, narrowed to what this pass needs to know. */
  dial(input: {
    engagementId: string;
    candidateId: string;
    sessionId: string;
    kind: PhoneAttemptKind;
    number: DialableNumber;
    now: Date;
    testGateId?: string;
  }): Promise<{
    status: 'dialing' | 'refused';
    refusal?: string;
    /**
     * Admission's stable sub-code, when admission is what refused. Carried
     * through the port rather than dropped at it: the port is exactly where
     * the old code lost it, and a value that never crosses the seam cannot be
     * counted on the other side.
     */
    detail?: string;
  }>;
}

export interface PhoneDueDeps {
  readonly config: PhoneScreeningConfig;
  readonly reader: PhoneRuntimeReader;
  readonly stores: Pick<PhoneStores, 'backlog'>;
  readonly sessions: PhoneSessionPort;
  readonly dialer: PhoneDialPort;
  /** The live appointment of an engagement, for the `scheduled` case only. */
  readonly liveAppointmentStart: (engagementId: string) => Promise<string | null>;
  /**
   * M017 kill-switch hold: true while `ASHBY_PHONE_PARSING_ENABLED` is off.
   * Consulted once per pass, so a flipped switch takes effect on the next
   * pass. Only an explicit `true` holds; absent means no hold, which keeps
   * every existing test double of this port unchanged.
   */
  readonly holdPhoneParsing?: () => boolean;
  /**
   * M045 S5a (0186). Which reads the pass makes; absent is today
   * (`backlog` + `legacy`), so every existing test double and caller is
   * unchanged. A mode is honoured only when its reader below is supplied: a
   * switch turned on without its reader is today's read, never no read.
   */
  readonly modes?: PhoneDueModes;
  /** `phone_due_gate`: the halt and the test gate in one read (`modes.gate = 'gate'`). */
  readonly dueGate?: (input: { now: Date }) => Promise<PhoneDueGateAnswer>;
  /** `list_phone_due`: the rows that can dial now (`modes.read = 'dialable'`). */
  readonly listDialableDue?: PhoneRuntimeReader['listDueEngagements'];
  /**
   * M045 S5a. Told when a switched-on read failed (an error or an answer that
   * cannot be read) and the pass fell back to today's reads for this pass:
   * `gate` for `phone_due_gate`, `read` for `list_phone_due`. Diagnostics
   * only: a throwing sink changes nothing the pass decides.
   */
  readonly onFallback?: (kind: PhoneDueFallbackKind) => void;
  /**
   * Call now (0214): `list_phone_call_now_due`, the urgent read. Supplied only
   * while `ASHBY_PARTNER_CALL_NOW_ENABLED` is on; absent, the pass is today's
   * byte for byte. Never read under a test gate, while halted, or outside the
   * calling window. Its rows already pass the due read's own test
   * (`phone_due_row_dialable`, not sibling-blocked); admission still decides each.
   */
  readonly listCallNowDue?: PhoneRuntimeReader['listDueEngagements'];
  /** Call now (0214): told once per pass when an urgent read failed. Diagnostics only. */
  readonly onCallNowReadFailed?: () => void;
  /**
   * M063 (challenge M5): true only when the urgent read carries the WhatsApp
   * booked-call half (`list_phone_wa_book_due`, WHATSAPP_BOOK_ENABLED on).
   * Then an urgent `scheduled` row is offered once its live appointment has
   * started (`liveAppointmentStart`, the queue path's check, kept in TS: kind
   * `scheduled` admission does not check the start). Absent or false: an
   * urgent `scheduled` row is skipped `unknown_state`, exactly today's branch.
   */
  readonly urgentScheduled?: boolean;
  /** Told when the separate call-back read (or its dialable check) failed. Diagnostics only. */
  readonly onCallbackReadFailed?: () => void;
  /**
   * The minimum gap between ordinary dials. Absent (the setting at 0): nothing
   * is read, nothing is held, today's pass. One object for the process, never
   * one per pass: it remembers the last dial.
   */
  readonly pace?: PhoneDialPace;
}

/** Which switched-on read failed and was replaced by today's for one pass. */
export type PhoneDueFallbackKind = 'gate' | 'read';

export interface PhoneDueOptions {
  readonly now: Date;
  readonly limit: number;
  /**
   * The clock read again AT EACH DIAL. Defaults to the host clock; injected
   * only so a test can pin it.
   *
   * ── WHY `now` IS NOT ENOUGH, AND WHY THIS IS NOT A NICETY ────────────
   * `now` is the instant the PASS began, and the pass is SEQUENTIAL: each
   * `dial()` awaits `ensureReadyWorker`, which claims a machine, starts it on
   * Fly and then polls for readiness for up to `PHONE_WORKER_READY_TIMEOUT_SEC`
   * (120s). A cold boot is ~30s and a degraded one is minutes, so by the time
   * the eighth of ten dials is placed the pass clock can be several minutes
   * stale.
   *
   * That clock is handed to `admit_phone_attempt` as `p_now`, and 0042 mints
   * `lease_expires_at := p_now + lease_seconds` FROM IT. A late dial in a long
   * pass is therefore admitted with a lease that is already half spent — or,
   * past `leaseSeconds` of drift, one that has ALREADY EXPIRED. The reclaim
   * sweep runs on a real clock and abandons the attempt while the candidate's
   * phone is still ringing; they then answer and talk to a bot whose attempt
   * the database has written off, and the screening is discarded because
   * `assessment.completed` is gated on `in_call`.
   *
   * The `lease_too_short` gate could not catch it: it measured the remaining
   * lease against the SAME stale clock and always saw a full window. Nor could
   * the answer re-base — `heartbeat_phone_attempt_by_epoch` requires
   * `lease_expires_at > p_now` and refuses by design to revive a lapsed lease.
   *
   * Reading the clock here also re-dates the IST-window check inside
   * admission, so a pass that begins inside the window and runs past its close
   * stops dialling instead of placing calls outside it.
   */
  readonly clock?: () => Date;
}

const ZERO: PhoneDueResult = Object.freeze({
  status: 'disabled',
  examined: 0,
  offered: 0,
  dialing: 0,
  skipped: Object.freeze({}),
  refusals: Object.freeze({}),
});

/**
 * The kind this engagement's next attempt must carry.
 *
 * `admit_phone_attempt` refuses `kind_not_admissible` when the state and the
 * kind disagree, so this is not a preference — it is the only kind that state
 * can be admitted with. The one genuine choice is `initial` versus
 * `no_answer_retry`, and it is decided by whether the candidate has been
 * dialled before, which is what the counter records.
 */
export function dueAttemptKind(row: DuePhoneEngagement): PhoneAttemptKind | null {
  if (row.state === 'reconnecting') return 'reconnect';
  if (row.state === 'scheduled') return 'scheduled';
  if (row.state === 'eligible') return row.noAnswerAttempts > 0 ? 'no_answer_retry' : 'initial';
  return null;
}

/**
 * Whether the runtime-side clock says this row is due yet.
 *
 * `eligible` defers to `next_eligible_at`, which the database also enforces —
 * checking it here saves a refusal, it does not replace one.
 *
 * `reconnecting` is the case the database CANNOT decide: 0042 leaves the
 * reconnect backoff to "a worker clock rather than a database fact", so this
 * is the only place it exists. Dialling a dropped call back instantly would be
 * both useless and hostile.
 */
export function dueByClock(
  row: DuePhoneEngagement,
  now: Date,
  reconnectBackoffSeconds: number,
): boolean {
  if (row.state === 'reconnecting') {
    if (row.updatedAt === null) return false;
    const since = Date.parse(row.updatedAt);
    if (!Number.isFinite(since)) return false;
    return now.getTime() >= since + reconnectBackoffSeconds * 1_000;
  }
  if (row.nextEligibleAt === null) return true;
  const at = Date.parse(row.nextEligibleAt);
  if (!Number.isFinite(at)) return true;
  return now.getTime() >= at;
}

function bump(counts: Record<string, number>, key: string): void {
  counts[key] = (counts[key] ?? 0) + 1;
}

// ── HEAD BLOCKING (2026-12-10) ────────────────────────────────────────
// The pass used to read the `limit` oldest due rows and work only on those.
// A skip or a refusal does not touch a row, so a row that cannot be dialled
// kept its place at the head on every pass: on 2026-12-10 two paused-mapping
// refusals, six callbacks booked for later and two reconnects whose session
// had already ended filled all ten slots, and the lane placed no call with
// 430 waiting (`phone_due_diag` `ex10:of2:di0`, pass after pass).
//
// So the limit is now a BUDGET of offers, not a count of rows read:
//   * a skip never spends it;
//   * a refusal about the ROW (`PHONE_DUE_ROW_REFUSALS`) gives it back;
//   * a refusal about the LANE (at capacity, the fleet cap, the window, the
//     halt, the machinery) keeps it, exactly as before, so a full fleet is
//     not asked again for every row in the window.
// The first read is the one the pass always made (`limit` rows). Only when
// it is full and the budget is not spent does the pass read ONCE more, a
// window of `phoneDueReadWindow(limit)` rows, and carry on past the rows it
// has already seen. A healthy pass therefore reads and does exactly what it
// did before; a blocked one does at most one extra bounded read.

/** The read window is this many times the per-pass limit... */
export const PHONE_DUE_READ_WINDOW_FACTOR = 4;
/** ...and never more than this many rows, whatever the limit. */
export const PHONE_DUE_READ_WINDOW_MAX = 100;

/**
 * The per-pass budget: the limit, as an integer in [1, window max]. The
 * config already bounds it to 1..25; this only keeps a stray value from
 * becoming an unbounded or empty pass.
 */
export function phoneDueBudget(limit: number): number {
  if (!Number.isFinite(limit) || limit < 1) return 1;
  return Math.min(PHONE_DUE_READ_WINDOW_MAX, Math.floor(limit));
}

/**
 * Rows the widened read asks for: four times the limit, at most 100.
 *
 * Why four: it absorbs three times the limit in undialable rows at the head
 * (30 at a limit of 10, three times the 2026-12-10 head) while keeping a
 * blocked pass's worst-case work within a few times what a healthy pass at
 * the same limit already does. Why 100: four times the configured ceiling of
 * 25, and half the read seam's own hard cap (`PHONE_RUNTIME_MAX_ROWS`).
 */
export function phoneDueReadWindow(limit: number): number {
  return Math.min(
    PHONE_DUE_READ_WINDOW_MAX,
    phoneDueBudget(limit) * PHONE_DUE_READ_WINDOW_FACTOR,
  );
}

/**
 * Due call-backs the separate read asks for. Small, but well above the number
 * offered: the ones that cannot be dialled are passed over, and this is how
 * many of them can stand in front before one is missed (the main queue still
 * holds it then, and an unkept appointment leaves the read once it expires).
 */
export const PHONE_DUE_CALLBACK_WINDOW = 50;

export async function runPhoneDuePass(
  deps: PhoneDueDeps,
  options: PhoneDueOptions,
): Promise<PhoneDueResult> {
  // ── THE THREE SWITCHES, AND WHY `dialMode` IS ONE OF THEM ───────────
  // The two flags are obvious. `dialMode === 'off'` belongs here with them,
  // and putting it anywhere later would be a real hazard.
  //
  // The dial controller does NOT gate on the mode: it gates on the two flags
  // and a configured trunk, then ADMITS, and only afterwards hands the
  // originate to whichever client `resolvePhoneSipClient` chose — which for
  // `off` is the synthetic one. So `off` already guarantees no carrier is
  // reached. What it does NOT guarantee, once P5 supplies the first
  // production caller, is that nothing is spent: admission writes a real
  // `phone_call_attempts` row, takes one of the ten fleet slots, and charges
  // the candidate's IST-day index and no-answer budget. An operator who set
  // `off` and armed the runtime expecting a dry run would silently burn a
  // day of every due candidate's budget against calls that never happened.
  //
  // `synthetic` is deliberately NOT gated here: rehearsing admission is the
  // entire point of that mode. `off` means off.
  if (
    !deps.config.screeningEnabled
    || !deps.config.runtimeEnabled
    || deps.config.dialMode === 'off'
  ) {
    return ZERO;
  }

  // ── THE HALT, FIRST, AND FAIL CLOSED ────────────────────────────────
  // A control row we cannot read is a stop, not a go. A candidate test gate
  // is the only narrowly-scoped exception, and it is valid only while the
  // named global halt is the ordinary operator pause. That test is sound only
  // because 0110 makes `halt_reason` the MOST RESTRICTIVE reason raised while
  // halted: before it, a legal hold raised during a pause left
  // `operator_pause` on the row and this gate dialled straight through it.
  let testGate = null as Awaited<ReturnType<NonNullable<PhoneRuntimeReader['activeTestGate']>>>;
  // The three facts the halt decision reads, from whichever read is switched on.
  let admission: Awaited<ReturnType<PhoneStores['backlog']>>['admission'];
  const fellBack = (kind: PhoneDueFallbackKind): void => {
    try {
      deps.onFallback?.(kind);
    } catch {
      // Diagnostics must never affect the pass.
    }
  };
  let gateRead = false;
  if (deps.modes?.gate === 'gate' && deps.dueGate !== undefined) {
    // M045 S5a: ONE read (`phone_due_gate`) for the switch and the gate. Its
    // answer carries the same fail-closed meaning (a missing control row is a
    // halt, and so is any field the parser cannot read as "running").
    //
    // ── ITS FAILURE IS NOT A HALT: IT IS TODAY'S READS, FOR THIS PASS ──
    // An error or an answer that cannot be read (0186 not applied, a stale
    // schema cache, a grant, a timeout) says nothing about the switch. Halting
    // on it would stop the lane while `/health` (which reads the backlog) says
    // it is running, so the pass falls back to today's two reads instead, which
    // fail closed on their own errors exactly as they always have.
    try {
      const answer = await deps.dueGate({ now: options.now });
      testGate = answer.testGate;
      admission = {
        controlPresent: answer.controlPresent,
        halted: answer.halted,
        haltReason: answer.haltReason,
      };
      gateRead = true;
    } catch {
      fellBack('gate');
    }
  }
  if (!gateRead) {
    try {
      testGate = deps.reader.activeTestGate
        ? await deps.reader.activeTestGate({ now: options.now })
        : null;
    } catch {
      return { ...ZERO, status: 'halted' };
    }
    let backlog: Awaited<ReturnType<PhoneStores['backlog']>>;
    try {
      backlog = await deps.stores.backlog({ now: options.now });
    } catch {
      return { ...ZERO, status: 'halted' };
    }
    admission = backlog.admission;
  }
  const halted = admission?.halted !== false || admission?.controlPresent !== true;
  const gateMayRun = testGate !== null
    && admission?.controlPresent === true
    && admission.halted === true
    && admission.haltReason === 'operator_pause';
  // An active gate also freezes the ordinary lane if somebody has cleared the
  // halt unexpectedly: otherwise the gate would cease to be exclusive.
  if ((halted && !gateMayRun) || (!halted && testGate !== null)) {
    return { ...ZERO, status: 'halted' };
  }

  // Consulted ONCE per pass, and the same answer is used by both reads.
  const holdPhoneParsing = deps.holdPhoneParsing?.() === true;
  // ── M045 S5a: THE DIALABLE READ (`PHONE_DUE_READ_MODE=dialable`) ─────
  // `list_phone_due` returns only rows that can dial now: today's due read
  // minus, evaluated live, the rows admission would refuse for a benign
  // reason about the row and the rows this pass would skip for an appointment
  // not yet started or a bound session that has ended, and (the SQL's
  // "sibling block") a person's later engagement while an earlier one of theirs
  // that this pass would claim first is dropped, which keeps today's
  // `candidate_already_offered` outcome. A blocked row leaves
  // the read while blocked and is back on the first pass after its cause
  // clears; nothing is marked. Same input, same order, same columns, so the
  // queue, the budget, the one widening and every gate below run unchanged,
  // and admission still decides every row offered.
  //
  // NOT under a test gate: that read is the gate's one engagement, and
  // admission decides it exactly as it always has.
  //
  // ── ITS FAILURE IS TODAY'S READ, FOR THIS PASS ──────────────────────
  // An error or an answer that cannot be read from `list_phone_due` falls
  // back to the legacy read for the rest of this pass (the widening and the
  // paused-mapping prediction included), so the lane dials exactly what it
  // dials today. Only a failure of the legacy read itself escapes, as today.
  let dialableRead = deps.modes?.read === 'dialable'
    && deps.listDialableDue !== undefined
    && testGate === null;
  const readInput = (limit: number) => ({
    nowIso: options.now.toISOString(),
    limit,
    // The SAME value `dueByClock` uses below. Passed rather than duplicated
    // so the SQL filter and the JS filter cannot drift apart into a batch
    // that reads rows it then always rejects.
    reconnectBackoffSeconds: deps.config.reconnectBackoffSeconds,
    onlyEngagementId: testGate?.engagementId,
    // M017. A held `phone_parsing` engagement is dropped by the READ, not by
    // a check in this loop: the batch is bounded in SQL, so rows filtered
    // here would keep their slots and starve the lane. Reconnects are never
    // held — the reader leaves that batch unfiltered.
    excludePhoneParsing: holdPhoneParsing,
  });
  const readDue = async (limit: number): Promise<readonly DuePhoneEngagement[]> => {
    if (dialableRead) {
      try {
        return await (deps.listDialableDue as PhoneRuntimeReader['listDueEngagements'])(
          readInput(limit),
        );
      } catch {
        dialableRead = false;
        fellBack('read');
      }
    }
    return deps.reader.listDueEngagements(readInput(limit));
  };

  // The read the pass has always made, with the same input.
  const due = await readDue(options.limit);

  const skipped: Record<string, number> = {};
  const refusals: Record<string, number> = {};
  let offered = 0;
  let dialing = 0;

  // EVERY time-based gate runs before a single number is read, because a
  // number is the one value in this lane worth not fetching speculatively.
  // An earlier draft fetched numbers after the clock filter but before the
  // appointment gate, which meant a `scheduled` row whose slot was still an
  // hour away had its number read anyway — a read that could not change the
  // outcome. The gate order here is the one the comment always claimed.
  // ── THE IST WINDOW, BEFORE ANY WRITE OR ANY NUMBER READ ─────────────
  // `admit_phone_attempt` is the AUTHORITY on the window and re-checks it
  // under the advisory lock; this is a cheap preflight, not a second opinion,
  // and it reuses `istWindowOpen` — the same predicate `admission.ts` calls,
  // through the same effective-window policy — so there is exactly one
  // temporary-cutoff and permanent-bound definition in TypeScript and it
  // cannot drift from the one in the database migrations.
  //
  // Without it the pass reached admission before the window was consulted,
  // which meant that through the closed hours it read every due candidate's
  // phone number out of SQL and minted a `call_sessions` row for each, four
  // times a minute, only to be refused `window_closed` every time. A write
  // and a number read that cannot change the outcome are exactly what the
  // gate order in this file exists to prevent.
  if (!istWindowOpen(options.now)) {
    return {
      status: 'ok',
      examined: due.length,
      offered: 0,
      dialing: 0,
      skipped: { outside_ist_window: due.length },
      refusals: {},
    };
  }

  // One engagement per CANDIDATE per pass. `uq_phone_engagements_application`
  // keys an engagement to an application link and the candidate index is not
  // unique, so one person applying to two roles has two engagements — two
  // independent budgets, two independent IST-day slots, and nothing in 0042
  // that stops both being admitted in the same second. The result would be
  // one phone ringing twice from a single pass.
  //
  // This bounds the hazard to a pass. It does NOT close it across passes or
  // across replicas: that needs a per-candidate guard inside
  // `admit_phone_attempt`, which is a 0042 change and is recorded as a
  // residual rather than smuggled in here.
  const offeredCandidates = new Set<string>();

  // ── THE QUEUE, THE BUDGET AND THE ONE WIDENING (2026-12-10) ─────────
  // See "HEAD BLOCKING" above `PHONE_DUE_READ_WINDOW_FACTOR`. The rows of the
  // first read are worked in order; when they run out with budget left, and
  // the first read was full (so more rows may be due), ONE wider read is made
  // and only the rows not yet seen are appended. Order is the reader's order
  // throughout: reconnects first, then oldest `updated_at` first.
  const budget = phoneDueBudget(options.limit);
  const backoff = deps.config.reconnectBackoffSeconds;
  const queue: DuePhoneEngagement[] = [...due];
  const seen = new Set<string>(due.map((r) => r.engagementId));
  // Nothing more to read when the first read was not full (it already held
  // every due row), or under a test gate (the read is that one engagement).
  let exhausted = testGate !== null || due.length < budget;
  let cursor = 0;
  let examined = 0;
  // Offers charged to the budget. A row-scoped refusal gives its charge back,
  // but at most `budget` times per pass: every refused offer has already cost
  // an `ensureSession` (which can insert) and an admission round trip, so a
  // pass makes at most 2 x budget offers whatever the mix of the head.
  let spent = 0;
  let refunds = 0;

  // ── A PAUSED MAPPING IS PREDICTED, NOT OFFERED ──────────────────────
  // `admit_phone_attempt` refuses an engagement whose Ashby job mapping is
  // not `enabled`, and goes on refusing it for as long as the mapping stays
  // paused: before this, such a row cost an `ensureSession` and an admission
  // round trip on every pass for ever. One bounded, advisory read per read
  // of due rows predicts it instead. The row is counted under the refusal
  // admission gives it, so the vocabulary is unchanged, but it is not
  // offered and it claims nothing. Advisory both ways: a failed or absent
  // check predicts nothing and the row is offered exactly as before, and a
  // prediction can only keep a row out, never let one in. Skipped under a
  // test gate, whose one row is decided by admission as it always was.
  const mappingNotEnabled = new Set<string>();
  const predictMappings = async (rows: readonly DuePhoneEngagement[]): Promise<void> => {
    if (testGate !== null || deps.reader.listMappingNotEnabled === undefined) return;
    // M045 S5a: the dialable read already drops every row whose mapping is
    // missing or not `enabled` (admission's own test, wider than the
    // `paused`/`drift` list here), so the prediction could only ever find
    // nothing. Skipped rather than asked, saving its reads every pass.
    if (dialableRead) return;
    // Only rows that pass the clock: a row that is not due is not asked about.
    const ids = rows
      .filter((r) => dueAttemptKind(r) !== null && dueByClock(r, options.now, backoff))
      .map((r) => r.engagementId);
    if (ids.length === 0) return;
    try {
      const found = await deps.reader.listMappingNotEnabled({ engagementIds: ids });
      for (const id of ids) if (found.has(id)) mappingNotEnabled.add(id);
    } catch {
      // Advisory. Admission still refuses the row, as it did before.
    }
  };
  await predictMappings(due);

  // ── ONE OFFER PER LINE PER PASS (0114, C8-F) ────────────────────────
  // The candidate Set above dedups ROWS, and one person can be several rows:
  // two applications from one mobile produced two candidates, both offered in
  // the same pass, and the phone rang twice (prod lines ffc393 / 3247c3). So
  // the line is deduped too, keyed on the number's SHA-256 digest — the form
  // `DialableNumber` already exposes — so the raw number is never read here,
  // never stored in the Set beyond the pass, and never emitted.
  //
  // Like the candidate Set it bounds the hazard to a pass. Across passes and
  // replicas `admit_phone_attempt`'s line-scoped Guards A/B (0114 §6) are the
  // authority; this only stops the pass from spending a session and an
  // admission round trip on a refusal it can predict.
  //
  // Checked BEFORE `ensureSession` (a write), claimed only once a session
  // exists — the same "claim after every gate" rule as the candidate Set, so
  // a row skipped `no_session` does not suppress a sibling on the same line.
  const offeredLines = new Set<string>();

  // ── CALL NOW (0214): THE URGENT READ BETWEEN TWO DIALS ──────────────
  // Only with its reader (the call-now switch on) and never under a test
  // gate. The halt and the calling window have already returned above, so a
  // halted or closed lane makes no urgent read. The read is made once before
  // the queue and again before an ordinary offer whenever an ordinary offer
  // was made since the last read, so a stamped row waits for at most one
  // dial. Its rows go first, outside the budget, at most
  // PHONE_DUE_CALL_NOW_MAX per pass, through the same offer path (number,
  // line, session, admission). One offer per candidate and per line per pass
  // holds across both: `dialledCandidates` holds every candidate offered by
  // either, and an ordinary row whose candidate was offered urgently is
  // skipped `candidate_already_offered` (that can only happen after an
  // urgent offer). A failed read is reported once and ends urgent reads for
  // the pass; the ordinary queue goes on as today. An urgent row is tried at
  // most once per pass, whether it was offered, skipped or refused, and a
  // lane-wide refusal of an urgent dial ends urgent offers for the pass.
  const callNowRead = testGate === null ? deps.listCallNowDue : undefined;
  const dialledCandidates = new Set<string>();
  const offeredEngagements = new Set<string>();
  const callNowTried = new Set<string>();
  const callNowSkipped: Record<string, number> = {};
  let callNowReads = 0;
  let callNowOffered = 0;
  let callNowDialing = 0;
  let callNowFailed = false;
  let callNowEnded = false;
  let ordinarySinceRead = 0;
  const clock = options.clock ?? (() => new Date());
  // The dial gap (dial-pace.ts). Undefined = off.
  const pace = deps.pace;
  // With the gap on, the first dial that found no free call server ends the
  // queue for this pass: the next row would wait for the same servers.
  let noServer = false;
  // Rows the separate call-back read brought in (see "DUE CALL-BACKS FIRST").
  const callbackRows = new Set<string>();

  // One offer: the number, the line, the session, then admission. Shared by
  // the queue and the urgent read, so both offer a row the same way. Answers
  // the skip code, or null when the row was offered.
  const offer = async (
    row: DuePhoneEngagement,
    kind: PhoneAttemptKind,
    number: DialableNumber | undefined,
    lane: 'queue' | 'urgent',
  ): Promise<string | null> => {
    if (number === undefined) return 'no_dialable_number';
    if (offeredLines.has(number.digest)) return 'line_already_offered';

    const sessionId = await deps.sessions.ensureSession({
      engagementId: row.engagementId,
      candidateId: row.candidateId,
      roleId: row.roleId,
      existingSessionId: row.sessionId,
    });
    if (sessionId === null) return 'no_session';

    offeredLines.add(number.digest);
    dialledCandidates.add(row.candidateId);
    offeredEngagements.add(row.engagementId);
    offered += 1;
    if (lane === 'queue') {
      spent += 1;
      ordinarySinceRead += 1;
    } else {
      callNowOffered += 1;
      // The queue then skips this person's rows (gathered or not).
      offeredCandidates.add(row.candidateId);
    }
    // FRESH, per dial. See `PhoneDueOptions.clock`: this instant becomes the
    // attempt's lease start, and the pass clock can be minutes old by now.
    const startedAt = clock();
    const result = await deps.dialer.dial({
      engagementId: row.engagementId,
      candidateId: row.candidateId,
      sessionId,
      kind,
      number,
      now: startedAt,
      testGateId: testGate?.id,
    });
    // Only a call that went out restarts the gap, whoever it was for:
    // `originate_failed` reached the provider too. A refusal by admission or a
    // put-back (`worker_not_ready`) called nobody and leaves the gap alone.
    if (result.status === 'dialing' || result.refusal === 'originate_failed') {
      pace?.noteDial(startedAt.getTime());
    }
    if (result.status === 'dialing') {
      dialing += 1;
      if (lane === 'urgent') callNowDialing += 1;
    } else {
      const key = phoneRefusalCountKey(result.refusal ?? 'unknown', result.detail);
      bump(refusals, key);
      // A refusal about THIS row says nothing about the next one, so its
      // charge is given back. A lane-wide refusal keeps it.
      // Past `budget` refunds it spends like any other refusal. An urgent
      // offer never charged the budget, so it has nothing to give back.
      // A due call-back's refund is not counted against that bound: the ones
      // that cannot be dialled must not use the pass up before the ones that
      // can (at most PHONE_DUE_CALLBACK_WINDOW of them).
      if (lane === 'queue' && PHONE_DUE_ROW_REFUSALS.has(key)) {
        if (callbackRows.has(row.engagementId)) {
          spent -= 1;
        } else if (refunds < budget) {
          refunds += 1;
          spent -= 1;
        }
      }
      if (pace !== undefined && key === 'worker_not_ready') noServer = true;
      // A lane-wide refusal of an urgent dial ends urgent offers for the pass.
      if (lane === 'urgent' && !PHONE_DUE_ROW_REFUSALS.has(key)) callNowEnded = true;
    }
    return null;
  };

  const serveCallNow = async (): Promise<void> => {
    if (callNowRead === undefined || callNowFailed || callNowEnded || callNowOffered >= PHONE_DUE_CALL_NOW_MAX) return;
    ordinarySinceRead = 0;
    let rows: readonly DuePhoneEngagement[];
    callNowReads += 1;
    try {
      // A fresh clock: the pass clock can be minutes old by the second read.
      rows = await callNowRead({
        ...readInput(PHONE_DUE_CALL_NOW_MAX - callNowOffered),
        nowIso: clock().toISOString(),
        onlyEngagementId: undefined,
      });
    } catch {
      callNowFailed = true;
      try {
        deps.onCallNowReadFailed?.();
      } catch {
        // Diagnostics must never affect the pass.
      }
      return;
    }
    for (const row of rows.slice(0, PHONE_DUE_CALL_NOW_MAX)) {
      if (callNowOffered >= PHONE_DUE_CALL_NOW_MAX || callNowEnded) break;
      if (callNowTried.has(row.engagementId)) { bump(callNowSkipped, 'engagement_already_tried'); continue; }
      if (offeredEngagements.has(row.engagementId)) { bump(callNowSkipped, 'engagement_already_offered'); continue; }
      if (dialledCandidates.has(row.candidateId)) { bump(callNowSkipped, 'candidate_already_offered'); continue; }
      callNowTried.add(row.engagementId);
      const kind = dueAttemptKind(row);
      // The read returns `eligible` rows only; anything else is not offered.
      // M063: a `scheduled` row only with the booked half (urgentScheduled), and only once its slot started.
      if (kind === null || kind === 'reconnect' || (kind === 'scheduled' && deps.urgentScheduled !== true)) {
        bump(callNowSkipped, 'unknown_state');
        continue;
      }
      if (kind === 'scheduled') {
        const startsAt = await deps.liveAppointmentStart(row.engagementId);
        const at = startsAt === null ? Number.NaN : Date.parse(startsAt);
        if (!Number.isFinite(at) || clock().getTime() < at) { bump(callNowSkipped, 'appointment_not_due'); continue; }
      }
      const numbers = await deps.reader.listDialableNumbers({ candidateIds: [row.candidateId] });
      const skip = await offer(row, kind, numbers.get(row.candidateId), 'urgent');
      if (skip !== null) bump(callNowSkipped, skip);
    }
  };

  await serveCallNow();

  // ── DUE CALL-BACKS FIRST (2026-12-26) ───────────────────────────────
  // The due read is one list, oldest `updated_at` first, and a pass sees at
  // most `limit + window` rows of it. A call-back booked after a large import
  // sits behind the whole import, so people who had chosen a time were called
  // hours late or not at all. Due call-backs are therefore read on their own
  // and put ahead of first calls and re-dials, behind reconnects (a person was
  // on the line). From there they are ordinary queue rows: the same gates, the
  // same budget, one offer per person, and never twice in one pass (`seen`).
  //
  // ── ONE THAT CANNOT BE DIALLED MUST NOT BLOCK THE NEXT ──────────────
  // With the dialable read on, each is asked of `list_phone_due` (its own row
  // only) when the queue reaches it: that applies every live blocker and the
  // sibling rule, and a row it leaves out is passed over as if it had never
  // been read. A row the main read just returned needs no question. A row that
  // passes and is refused by admission all the same, and with the legacy read
  // every such row, gives its charge back in `offer` without using up the
  // pass's refunds, so the queue always gets to the call-back behind it.
  //
  // A failed read leaves the queue exactly as it was. A failed check leaves the
  // rest to admission and is not asked again in this pass.
  const callbackReadFailed = (): void => {
    try {
      deps.onCallbackReadFailed?.();
    } catch {
      // Diagnostics must never affect the pass.
    }
  };
  let callbacksUnread = false;
  const readCallbacks = async (): Promise<readonly DuePhoneEngagement[]> => {
    if (deps.reader.listDueCallbacks === undefined) return [];
    try {
      return await deps.reader.listDueCallbacks(readInput(PHONE_DUE_CALLBACK_WINDOW));
    } catch {
      callbacksUnread = true;
      callbackReadFailed();
      return [];
    }
  };
  // Call-backs `list_phone_due` has not answered for yet.
  const unasked = new Set<string>();
  const listedDialable = async (row: DuePhoneEngagement): Promise<boolean> => {
    if (!unasked.has(row.engagementId)) return true;
    try {
      const found = await (deps.listDialableDue as PhoneRuntimeReader['listDueEngagements'])({
        ...readInput(1),
        onlyEngagementId: row.engagementId,
      });
      return found.some((r) => r.engagementId === row.engagementId);
    } catch {
      unasked.clear();
      callbackReadFailed();
      return true;
    }
  };
  // Two reads that do not depend on each other.
  const [callbacks] = await Promise.all([readCallbacks(), pace?.refresh(clock().getTime())]);
  if (callbacks.length > 0) {
    for (const row of callbacks) callbackRows.add(row.engagementId);
    const added = callbacks.filter((row) => !seen.has(row.engagementId));
    for (const row of added) {
      seen.add(row.engagementId);
      if (dialableRead) unasked.add(row.engagementId);
    }
    const others = queue.filter((row) => !callbackRows.has(row.engagementId));
    queue.splice(
      0,
      queue.length,
      ...others.filter((row) => row.state === 'reconnecting'),
      ...callbacks,
      ...others.filter((row) => row.state !== 'reconnecting'),
    );
    await predictMappings(added);
  }

  // Each round: the cheap gates over the queue until as many rows are ready
  // as the budget still allows, ONE number read for those rows, then the
  // offers. A round is repeated only when skips or row-scoped refusals left
  // budget unspent, and it always consumes rows, so the rounds and number
  // reads are bounded by the queue (at most `limit + phoneDueReadWindow(limit)`
  // rows, plus the due call-backs). The first round always asks for numbers,
  // even for no rows, exactly as the single-round pass did.
  let firstRound = true;
  while (spent < budget && !noServer) {
    const ready: Array<{ row: DuePhoneEngagement; kind: PhoneAttemptKind }> = [];
    // Gather only what this round can still offer: no number is read and no
    // candidate is claimed for a row the pass would then drop.
    const want = Math.max(1, budget - spent);
    while (ready.length < want) {
      if (cursor >= queue.length) {
        if (exhausted) break;
        // THE ONE WIDENING. At most once per pass, and only past the rows
        // already seen; the reader's own bound and ordering apply.
        exhausted = true;
        // Not while the dial gap is closed: the first read put the reconnects
        // first and due call-backs have their own read, so the wider one would
        // return rows to hold. If the call-back read failed, it is still made.
        if (!callbacksUnread && pace?.closed(clock().getTime()) === true) break;
        const wider: DuePhoneEngagement[] = [];
        for (const r of await readDue(phoneDueReadWindow(options.limit))) {
          if (seen.has(r.engagementId)) continue;
          seen.add(r.engagementId);
          wider.push(r);
        }
        queue.push(...wider);
        await predictMappings(wider);
        continue;
      }
      const row = queue[cursor] as DuePhoneEngagement;
      cursor += 1;
      examined += 1;

      const kind = dueAttemptKind(row);
      if (kind === null) { bump(skipped, 'unknown_state'); continue; }
      if (!dueByClock(row, options.now, backoff)) {
        bump(skipped, 'not_yet_due');
        continue;
      }
      if (mappingNotEnabled.has(row.engagementId)) {
        bump(refusals, PHONE_DUE_MAPPING_NOT_ENABLED);
        continue;
      }
      if (offeredCandidates.has(row.candidateId)) {
        bump(skipped, 'candidate_already_offered');
        continue;
      }

      // A due call-back `list_phone_due` leaves out: as if it was never read.
      if (!(await listedDialable(row))) { examined -= 1; continue; }

      if (kind === 'scheduled') {
        // The appointment's START is the due moment, and 0042 does not carry
        // it on the engagement — only the `scheduled` state. So it is read,
        // and a slot that has not arrived is simply not due yet.
        const startsAt = await deps.liveAppointmentStart(row.engagementId);
        const at = startsAt === null ? Number.NaN : Date.parse(startsAt);
        if (!Number.isFinite(at) || options.now.getTime() < at) {
          bump(skipped, 'appointment_not_due');
          continue;
        }
      }

      // ── THE DIAL GAP ────────────────────────────────────────────────
      // A first call or a re-dial inside the gap is held: skipped, never
      // broken out on (a call-back or a reconnect may be behind it), and
      // before its number is read or its candidate claimed. One that may go
      // is gathered ALONE, after every dial already gathered: those dials
      // close the gap, and then its number must not have been read.
      const paced = pace !== undefined && isPacedKind(kind);
      if (paced && pace.closed(clock().getTime())) {
        bump(skipped, PHONE_DUE_HELD);
        continue;
      }
      if (paced && ready.length > 0) {
        cursor -= 1;
        examined -= 1;
        break;
      }

      // The candidate's one offer per pass is claimed HERE, after every gate,
      // and not at the check above. A `scheduled` row whose slot has not
      // arrived is skipped `appointment_not_due` — it was never offered, so
      // spending the candidate's slot on it would silently suppress a sibling
      // engagement that IS due, and the health surface would show one
      // `appointment_not_due` and one `candidate_already_offered` with nothing
      // to say the second was caused by the first.
      offeredCandidates.add(row.candidateId);
      ready.push({ row, kind });
      if (paced) break;
    }

    if (ready.length === 0 && !firstRound) break;
    firstRound = false;

    const numbers = await deps.reader.listDialableNumbers({
      candidateIds: ready.map((r) => r.row.candidateId),
    });

    for (const { row, kind } of ready) {
      // The budget is spent: the rest of this round waits for the next pass.
      if (spent >= budget || noServer) break;
      // Call now (0214): between two dials, the urgent read goes first.
      if (ordinarySinceRead > 0) await serveCallNow();
      // Only after an urgent offer of this person (0214); never otherwise.
      if (dialledCandidates.has(row.candidateId)) { bump(skipped, 'candidate_already_offered'); continue; }
      // The gap again, just before the offer: an urgent dial above may have closed it.
      if (pace !== undefined && isPacedKind(kind) && pace.closed(clock().getTime())) {
        bump(skipped, PHONE_DUE_HELD);
        offeredCandidates.delete(row.candidateId);
        continue;
      }
      const skip = await offer(row, kind, numbers.get(row.candidateId), 'queue');
      if (skip !== null) bump(skipped, skip);
    }

    if (exhausted && cursor >= queue.length) break;
  }

  const base = {
    status: 'ok' as const,
    examined,
    offered,
    dialing,
    skipped: Object.freeze(skipped),
    refusals: Object.freeze(refusals),
  };
  if (callNowRead === undefined) return base;
  return {
    ...base,
    callNow: Object.freeze({
      reads: callNowReads,
      offered: callNowOffered,
      dialing: callNowDialing,
      skipped: Object.freeze(callNowSkipped),
      readFailed: callNowFailed,
    }),
  };
}

// ═══════════════════════════════════════════════════════════════════════
// DUE-LOOP STARVATION (0114, C10d)
// ═══════════════════════════════════════════════════════════════════════
//
// THE DEFECT. From 2026-10-02 to 2026-10-03 09:08 IST the due pass answered
// `ok` on every tick, examined rows, and dialled NOBODY — every row was
// skipped `no_session` — and nothing alerted. A pass that runs and cannot
// dial looks, to every existing signal, exactly like a pass with nothing to
// do: the loop is ticking, no sweep is not-ok, nothing throws.
//
// THE RULE. Every count key a pass can produce is classified, once, here:
//   * `benign`   — the lane works, and policy or the candidate's own state
//                  says "not now": the IST window, not yet due, the per-pass
//                  and per-day caps, budgets, consent, suppression, a
//                  candidate's own unusable number, an operator-paused
//                  mapping. Any amount of these is a healthy quiet lane.
//   * `starving` — the MACHINERY cannot dial: no session could be
//                  provisioned, an unreadable halt, an unconfigured
//                  transport, an originate failure, a vocabulary the code
//                  does not know. Persisting, these mean calls are owed and
//                  none are being placed.
// A pass is STARVING when it answered `ok`, examined at least one row,
// dialled none, and saw at least one starving code. An episode is a run of
// consecutive starving passes; once it has lasted
// `PHONE_DUE_STARVATION_ALERT_SEC` the lane is `phone_due_starved`.
//
// The map is EXHAUSTIVE at compile time (`satisfies Record<PhoneDueCountKey,
// ...>` over the closed vocabularies), so a new skip, refusal, admission
// status or deferral code cannot be added without being classified here —
// including `line_already_offered` (0114 C8, R10), which is benign.

/** How a due-pass count key bears on starvation. */
export type PhoneDueCodeClass = 'benign' | 'starving';

type AdmissionRefusalDetail =
  | Exclude<AdmitPhoneAttemptStatus, 'ok'>
  | 'ok_without_attempt'
  | 'test_gate_unavailable'
  | 'test_gate_halt_not_permitted'
  | 'candidate_mismatch'
  | typeof PHONE_UNKNOWN_ADMISSION_DETAIL;

type AdmissionDeferralDetail = PhoneDeferralCode | typeof PHONE_UNKNOWN_ADMISSION_DETAIL;

/** Every key `runPhoneDuePass` can put in `skipped` or `refusals`. */
export type PhoneDueCountKey =
  | PhoneDueSkip
  | Exclude<PhoneDialRefusal, typeof PHONE_ADMISSION_REFUSAL | typeof PHONE_ADMISSION_DEFERRAL>
  | 'unknown'
  | `${typeof PHONE_ADMISSION_REFUSAL}:${AdmissionRefusalDetail}`
  | `${typeof PHONE_ADMISSION_DEFERRAL}:${AdmissionDeferralDetail}`;

/** The classification. See the block comment above for the rule. */
export const PHONE_DUE_CODE_CLASS = Object.freeze({
  // ── skips ────────────────────────────────────────────────────────────
  not_yet_due: 'benign',
  outside_ist_window: 'benign',
  candidate_already_offered: 'benign',
  line_already_offered: 'benign',
  // The candidate's own number is absent or unusable: their data, not ours.
  no_dialable_number: 'benign',
  // THE 10-02 INCIDENT: a session could not be provisioned for the row.
  no_session: 'starving',
  appointment_not_due: 'benign',
  // Policy: the minimum gap between ordinary dials. A pass that only held rows
  // is not shown to the tracker at all (`phoneDueHeldNobodyDialled`).
  dial_gap_held: 'benign',
  // A code defect by construction (see PHONE_DUE_SKIPS).
  unknown_state: 'starving',
  // ── dial-controller refusals (no detail) ─────────────────────────────
  runtime_disabled: 'starving',
  transport_not_configured: 'starving',
  timeouts_misordered: 'starving',
  lease_too_short_for_gate: 'starving',
  room_unavailable: 'starving',
  lease_too_short: 'starving',
  worker_not_ready: 'starving',
  originate_failed: 'starving',
  // M064: no active caller line: the machinery cannot dial.
  no_caller_line: 'starving',
  // `result.refusal ?? 'unknown'`: a refusal that carried no code at all.
  unknown: 'starving',
  // ── admission refusals, by admission's own status ────────────────────
  'admission_refused:application_not_found': 'starving',
  'admission_refused:application_not_live': 'benign',
  'admission_refused:application_terminal': 'benign',
  'admission_refused:at_capacity': 'benign',
  'admission_refused:attempt_in_flight': 'benign',
  'admission_refused:consent_expired': 'benign',
  'admission_refused:consent_missing': 'benign',
  'admission_refused:consent_not_granted': 'benign',
  'admission_refused:consent_subset_missing': 'benign',
  'admission_refused:consent_template_inactive': 'starving',
  'admission_refused:daily_attempt_exists': 'benign',
  'admission_refused:engagement_terminal': 'benign',
  'admission_refused:halt_unreadable': 'starving',
  'admission_refused:halted': 'benign',
  'admission_refused:ingestion_not_ready': 'starving',
  'admission_refused:invalid_kind': 'starving',
  'admission_refused:kind_not_admissible': 'starving',
  'admission_refused:mapping_not_enabled': 'benign',
  'admission_refused:no_answer_budget_exhausted': 'benign',
  'admission_refused:not_found': 'starving',
  'admission_refused:not_yet_eligible': 'benign',
  'admission_refused:phone_invalid': 'benign',
  'admission_refused:state_not_admissible': 'starving',
  'admission_refused:suppressed': 'benign',
  'admission_refused:window_closed': 'benign',
  'admission_refused:candidate_call_in_flight': 'benign',
  'admission_refused:candidate_daily_attempt_exists': 'benign',
  'admission_refused:fleet_daily_cap_reached': 'benign',
  'admission_refused:ok_without_attempt': 'starving',
  'admission_refused:test_gate_unavailable': 'starving',
  'admission_refused:test_gate_halt_not_permitted': 'benign',
  'admission_refused:candidate_mismatch': 'starving',
  'admission_refused:unknown': 'starving',
  // ── local-preflight deferrals ────────────────────────────────────────
  'admission_deferred:cold_start': 'benign',
  'admission_deferred:screening_disabled': 'starving',
  'admission_deferred:runtime_disabled': 'starving',
  'admission_deferred:dial_mode_off': 'starving',
  // Allowlist mode: a candidate off the allowlist is policy, not a fault.
  'admission_deferred:dial_not_allowlisted': 'benign',
  'admission_deferred:window_closed_defer': 'benign',
  'admission_deferred:consent_preflight_refused': 'benign',
  'admission_deferred:unknown': 'starving',
} as const satisfies Record<PhoneDueCountKey, PhoneDueCodeClass>);

/**
 * The key a predicted paused-mapping row is counted under: the refusal
 * admission gives the same row, so operators read one code for one fact.
 */
export const PHONE_DUE_MAPPING_NOT_ENABLED =
  'admission_refused:mapping_not_enabled' as const satisfies PhoneDueCountKey;

/**
 * The refusals that are about THE ROW, and so give the pass's budget back
 * (2026-12-10 head blocking).
 *
 * A different axis from `PHONE_DUE_CODE_CLASS`. That map asks "is the
 * machinery broken?"; this set asks "would the NEXT row get the same
 * answer?". For everything listed here it would not: the refusal is about
 * this engagement, its application, its candidate or its number, and such a
 * row stays due and keeps its place, so if it kept its charge a head of such
 * rows would block the pass for ever.
 *
 * Everything NOT listed keeps its charge, as every refusal did before:
 * `at_capacity`, `fleet_daily_cap_reached`, `window_closed`, `halted`,
 * `halt_unreadable`, `consent_template_inactive`, every local-preflight
 * deferral except the consent one, every transport refusal and every
 * unknown code. Those say the LANE cannot take a call now, and asking again
 * for every row in the window would only multiply admission round trips and
 * session writes against the same answer. `dial_not_allowlisted` is
 * deliberately not listed either: allowlist mode is a rehearsal mode, and it
 * keeps today's cost rather than offering the whole window every pass.
 *
 * Typed against `PhoneDueCountKey`, so a misspelt member does not compile.
 */
export const PHONE_DUE_ROW_REFUSALS: ReadonlySet<string> = new Set<PhoneDueCountKey>([
  'admission_refused:application_not_found',
  'admission_refused:application_not_live',
  'admission_refused:application_terminal',
  'admission_refused:attempt_in_flight',
  'admission_refused:candidate_call_in_flight',
  'admission_refused:candidate_daily_attempt_exists',
  'admission_refused:consent_expired',
  'admission_refused:consent_missing',
  'admission_refused:consent_not_granted',
  'admission_refused:consent_subset_missing',
  'admission_refused:daily_attempt_exists',
  'admission_refused:engagement_terminal',
  'admission_refused:ingestion_not_ready',
  'admission_refused:kind_not_admissible',
  'admission_refused:mapping_not_enabled',
  'admission_refused:no_answer_budget_exhausted',
  'admission_refused:not_found',
  'admission_refused:not_yet_eligible',
  'admission_refused:phone_invalid',
  'admission_refused:state_not_admissible',
  'admission_refused:suppressed',
  'admission_deferred:consent_preflight_refused',
]);

/**
 * The class of a count key AS EMITTED. A key outside the closed map — which
 * the compile-time check says cannot be produced — reads as `starving`: an
 * unrecognised code is a fault to look at, never a reason to stay quiet.
 */
export function phoneDueCodeClass(key: string): PhoneDueCodeClass {
  return Object.prototype.hasOwnProperty.call(PHONE_DUE_CODE_CLASS, key)
    ? PHONE_DUE_CODE_CLASS[key as PhoneDueCountKey]
    : 'starving';
}

/** The starving codes of one pass, sorted. Empty for a non-starving pass. */
export function phoneDueStarvingCodes(result: PhoneDueResult): string[] {
  if (result.status !== 'ok' || result.examined <= 0 || result.dialing > 0) return [];
  const codes = [...Object.keys(result.skipped), ...Object.keys(result.refusals)]
    .filter((key) => phoneDueCodeClass(key) === 'starving');
  return [...new Set(codes)].sort();
}

/**
 * The pass held rows for the dial gap, dialled nobody and saw no fault: it says
 * nothing about whether the lane CAN dial, so the tracker must not see it.
 * Between two failing dials most passes are of this kind, and each would have
 * ended the starvation episode, so the alarm could never be raised while the
 * gap is on.
 */
export function phoneDueHeldNobodyDialled(result: PhoneDueResult): boolean {
  return result.status === 'ok'
    && (result.skipped[PHONE_DUE_HELD] ?? 0) > 0
    && result.dialing === 0
    && phoneDueStarvingCodes(result).length === 0;
}

/** Seconds between `phone_due_starved` warn lines while an episode lasts. */
export const PHONE_DUE_STARVATION_WARN_INTERVAL_SEC = 3600;

/** The publishable state of the starvation tracker. Codes and instants only. */
export interface PhoneDueStarvationState {
  /** The last observed pass was starving. */
  readonly starving: boolean;
  /** When the current episode's first starving pass was observed, or null. */
  readonly since: string | null;
  /** The episode has lasted at least the alert threshold. */
  readonly alarmed: boolean;
  /** The starving codes of the last starving pass (closed vocabulary). */
  readonly codes: readonly string[];
}

/** What one observation changed — the runtime turns these into log lines. */
export interface PhoneDueStarvationTransition {
  /** The episode crossed the threshold on THIS pass (audit once). */
  readonly alarmRaised: boolean;
  /** Emit the hourly `phone_due_starved` warn line now. */
  readonly warn: boolean;
  /** An alarmed episode ended on this pass (info line). */
  readonly cleared: boolean;
  /** Whole seconds the episode has lasted (0 when not starving). */
  readonly episodeSec: number;
}

export interface PhoneDueStarvationTracker {
  /** Feed one pass. Pure apart from its own state; the clock is a parameter. */
  observe(result: PhoneDueResult, nowMs: number): PhoneDueStarvationTransition;
  state(): PhoneDueStarvationState;
}

/**
 * The starvation episode tracker. PROCESS-LOCAL by design: each replica
 * answers for the passes it ran, like every other runtime count, and a
 * restart starts a fresh episode (a stated risk). A `halted` or `disabled`
 * pass ENDS an episode — the halt has its own reason, and "no
 * phone_due_starved while halted" is an explicit post-deploy check.
 */
export function createPhoneDueStarvationTracker(alertSec: number): PhoneDueStarvationTracker {
  const alertMs = Math.max(1, Math.trunc(alertSec)) * 1000;
  const warnMs = PHONE_DUE_STARVATION_WARN_INTERVAL_SEC * 1000;
  let sinceMs: number | null = null;
  let alarmed = false;
  let lastWarnMs: number | null = null;
  let codes: readonly string[] = [];

  return {
    observe(result, nowMs) {
      const starvingCodes = phoneDueStarvingCodes(result);
      if (starvingCodes.length === 0) {
        const cleared = alarmed;
        sinceMs = null;
        alarmed = false;
        lastWarnMs = null;
        codes = [];
        return { alarmRaised: false, warn: false, cleared, episodeSec: 0 };
      }
      codes = Object.freeze(starvingCodes);
      if (sinceMs === null) sinceMs = nowMs;
      const elapsedMs = Math.max(0, nowMs - sinceMs);
      const episodeSec = Math.floor(elapsedMs / 1000);
      if (elapsedMs < alertMs) {
        return { alarmRaised: false, warn: false, cleared: false, episodeSec };
      }
      const alarmRaised = !alarmed;
      alarmed = true;
      const warn = lastWarnMs === null || nowMs - lastWarnMs >= warnMs;
      if (warn) lastWarnMs = nowMs;
      return { alarmRaised, warn, cleared: false, episodeSec };
    },
    state() {
      return {
        starving: codes.length > 0,
        since: sinceMs === null ? null : new Date(sinceMs).toISOString(),
        alarmed,
        codes,
      };
    },
  };
}
