/**
 * services/r1-assessment.ts: score ONE completed R1 session (plan 6.1-6.7).
 *
 * Selected only for sessions with `interview_round_id IS NOT NULL`; the phone path
 * (`services/assessment.ts`) answers 409/throws `r1_session` for those. Flow:
 *
 *   load session, attempt, scorecard, thresholds, phase-labelled turns, administration log
 *   -> mask (commitment lines, candidate name) -> three-run scoring -> coverage/fidelity gate
 *   -> insert the v2 assessment -> r1_attach_assessment (round + audit)
 *   -> r1_apply_status_effect (the R1 interview's own status, on the round; the flag ships OFF).
 *
 * R1 IS ITS OWN PIPELINE (owner 2026-12-03, migration 0156). Every row this service writes carries
 * `source = 'r1'` (`R1_ASSESSMENT_SOURCE`), and the status effect sets only the round's R1 status
 * (`interview_rounds.status_write`): Selected, Reject pending 24 h, Rejected, Borderline. It never
 * reads or writes the candidate's screening (TA) status.
 *
 * WHICH SESSIONS ARE SCORED. A `completed` session, and a COUNTED attempt whose session ended
 * `failed` (the candidate left after the role-play started, the role-play silence ladder ran out,
 * or the residency cap ended it: `r1_settle_attempt` counts these per plan D1 and enqueues the
 * job in the same transaction while the round holds a live consent). Without this the attempt was
 * counted, the round closed, and nothing was ever scored: no scorecard, no recommendation, and a
 * round HR could neither read nor retake. A session that did not complete can NEVER pass the
 * gate (`session_not_completed`, `session_not_clean`, and `system_failure_outcome` for the
 * residency cap): HR gets a real scorecard and a `human_review` recommendation that says why.
 * An uncounted attempt, or a failed session whose consent was withdrawn, is never scored.
 *
 * IDEMPOTENT. A re-run for a session that already has a scored assessment skips the model
 * entirely and only re-drives the two RPCs, each of which is an idempotent no-op once done.
 * `uq_assessments_v2_session_revision` makes a concurrent double insert answer 23505, which
 * adopts the winner's row.
 *
 * THE VERDICT ALWAYS ACTS (owner 2026-11-26 and 2026-12-02, `lib/r1/verdict.ts`, switch
 * `R1_VERDICT_ALWAYS_ACTS`, default on). Whenever the scorer produced an overall, its verdict is
 * stored, attached and acted on, whatever the gate or the agreement checks say; those stay recorded
 * in `raw.r1` (`valid`, `gate`, `agreement`) and HR reads them as warnings beside the verdict. A
 * role-play below the turn floor is not scored at all (`too_little_roleplay`: no model call, no
 * verdict). With the switch off, the paragraph below is the whole rule again: any gate failure,
 * disagreement, evidence violation or incomplete scorecard is `human_review`.
 *
 * FAIL CLOSED TO human_review. Every path that cannot produce a score ends in a
 * recommendation of `human_review`, which has no status effect: (with the switch off) a gate
 * failure, a run disagreement, an evidence violation, an incomplete scorecard; a role whose active scorecard
 * is not the R1 scorecard (`r1_scorecard_mismatch`: no model call, no retry, because retrying
 * cannot fix configuration), and (on the FINAL queue attempt) a provider or validation
 * failure, which records a placeholder assessment so HR sees "needs human review" instead of
 * nothing, then rethrows so the job lands in the DLQ (`v_funnel_failures`, M3) as the
 * Mission Control alert. The exception is a failure the queue handler is about to DEFER (a
 * provider outage within its deferral budget, `options.willDefer`): that job is still alive, so
 * no placeholder is written for it (if the deferral then fails to commit on the final attempt,
 * the runtime's queue guard records the same placeholder through `recordR1ScoringFailure`).
 * A final-attempt failure AFTER a scored row was stored (the
 * round settlement threw) records no placeholder: the scored row stays the truth and a DLQ
 * replay re-drives the settlement through the adopt path.
 *
 * INTEGRITY NEVER BLOCKS A VERDICT (Lexy vision design F, X2). The integrity rows the scorer input
 * leaves out (interventions, and the 0219 utterances) are read with a bounded retry and wait. A read
 * that still fails fails a NON-final attempt with `r1_integrity_read_error`, as main did, so the
 * queue retries it (review S1); on the final attempt, and for rows still missing, rows with no count
 * or implausible held rows (review M3), the run never fails or dead-letters: it scores with what was
 * read plus the exact-text backstop and records `raw.r1.integrity_exclusion = { complete: false,
 * reasons }` beside the verdict. With nothing missing the field is absent and every payload is
 * exactly as before.
 *
 * No candidate text is logged or audited; audit metadata carries versions, thresholds and
 * stable codes only.
 */

import { supabase } from '../lib/supabase.js';
import { createLogger } from '../lib/logger.js';
import { DeepseekError } from '../lib/deepseek.js';
import { BusinessError, ProviderError } from '../lib/provider-resilience.js';
import { createProvenance } from '../lib/model-provenance.js';
import { loadActiveRoleScorecard } from '../lib/scorecards/store.js';
import { SCORE_MAX, type RoleScorecardVersion } from '../lib/scorecards/contracts.js';
import { ScorecardValidationError } from '../lib/scorecards/domain.js';
import { parseR1AdministrationLog, type R1AdminLogRow } from '../lib/r1/admin-log.js';
import {
  r1DeckFactsBlockFor, r1DeckFactsVersion, r1IkOffersEnabled, r1IndiaPlaybookEnabled,
} from '../lib/r1/deck-facts.js';
import { r1VerdictAlwaysActsEnabled } from '../lib/r1/config.js';
import {
  R1_TOO_LITTLE_ROLEPLAY, decideR1Verdict, type R1VerdictPolicy,
} from '../lib/r1/verdict.js';
import { createR1Infer, r1ScoringModel } from '../lib/r1/deepseek-runner.js';
import { parseEvidenceRef } from '../lib/r1/evidence.js';
import {
  parseR1CallMap, r1SpokenOutcomeTurns, type R1ParsedCallMap, type R1RawEvidenceTurn,
} from '../lib/r1/call-map.js';
import { computeStagedScoreSafely, type R1StagedScore } from '../lib/r1/staged-score.js';
import {
  R1_GATE_LIMITS,
  r1BelowScoringFloor,
  describeAdministrationQuality,
  evaluateR1Gate,
  type R1AdministrationQuality,
  type R1GateInput,
} from '../lib/r1/gate.js';
import {
  R1_RUBRIC_VERSION,
  R1_SCORING_PROMPT_VERSION,
  r1ScorecardMatchesRubric,
} from '../lib/r1/rubric.js';
import {
  parseR1Thresholds,
  scoreR1Transcript,
  type R1Recommendation,
  type R1ScoreOutcome,
  type R1Thresholds,
} from '../lib/r1/scorer.js';
import {
  computeTranscriptStats,
  maskR1Turns,
  toR1Turns,
  type R1TurnRow,
} from '../lib/r1/transcript.js';
// M044 S02: the ONE integrity import (design 6.3, 10.1): a pure helper that leaves Lexy's integrity
// checks out of the scorer input. Nothing else of integrity is read here.
import {
  R1_INTEGRITY_EXCLUSION_COLUMNS,
  R1_INTEGRITY_UTTERANCE_COLUMNS,
  R1_STRUCTURED_INTEGRITY_PHASES,
  r1IntegrityUtteranceCount,
  r1IntegrityIdentityEpisode,
  r1IntegrityTurnsToScore,
  r1IntegrityDistinctUtterances,
} from '../lib/r1/meet/integrity/scoring-exclusion.js';
// Structured Lexy bots (design v3, 6.4): a round pinned to a structured bot is scored there.
import {
  recordR1StructuredScoringFailure,
  runR1StructuredAssessment,
  type StructuredAssessmentContext,
} from '../lib/r1/structured/assessment.js';
import type { StructuredTurnRow } from '../lib/r1/structured/transcript.js';

const r1Log = createLogger('r1-assessment');

/**
 * `assessments.source` of every row the R1 scorer writes (0156 admits it). Every TA reader of the
 * column compares it with `phone` or reads one session, so an R1 row reads as it always did there,
 * and the CSV export and anyone else can tell an R1 interview result from a screening scorecard.
 */
export const R1_ASSESSMENT_SOURCE = 'r1';

/** The slice of the Supabase client this service needs (the real singleton satisfies it). */
export interface R1DbClient {
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  from(table: string): any;
  rpc(fn: string, args?: Record<string, unknown>): PromiseLike<{ data: unknown; error: unknown }>;
}

export interface R1AssessmentOptions {
  readonly client?: R1DbClient;
  /** The model boundary (tests inject; production uses the R1-only runner). */
  readonly infer?: (prompt: string) => Promise<unknown>;
  readonly now?: () => Date;
  /** True on the last queue attempt: a failure then records a human_review placeholder. */
  readonly finalAttempt?: boolean;
  /**
   * Asked on a failure with its stable `r1ErrorCode`: will the queue handler DEFER this job
   * (return it to `delayed` with the attempt refunded) instead of failing it? A job that will
   * defer is still alive and will be scored later, so it must not leave a `scoring_failed`
   * placeholder behind, even when this claim is the final attempt. Absent means "no".
   */
  readonly willDefer?: (code: string) => boolean;
  /** Test seam: a fixed prompt sentinel. */
  readonly sentinel?: string;
  /**
   * Test seam: the wait between the integrity reads' retries and polls, and the timer a read that has
   * not answered is raced against (production: real timers). See `R1_INTEGRITY_WORST_CASE_MS`.
   */
  readonly sleep?: (ms: number) => Promise<void>;
  /** Test seam: the per-read timeout (production: `R1_INTEGRITY_READ_TIMEOUT_MS`). */
  readonly integrityReadTimeoutMs?: number;
}

/**
 * Why the integrity exclusion may be incomplete (closed words, design F, X2). Recorded as
 * `raw.r1.integrity_exclusion = { complete: false, reasons }` beside the verdict; never a reason to
 * withhold or delay it beyond the bounded wait.
 *  - `read_failed`: the intervention or the utterance read still failed after its retries;
 *  - `rows_missing`: fewer utterance rows than the session facts' `integrity_utterances` after the poll;
 *  - `count_unknown`: utterance rows exist but the session facts carry no count;
 *  - `implausible`: the `candidate_held` rows covered more than half of the candidate's role-play
 *    turns (or every scorable candidate turn), so none of them was left out (review M3); recorded
 *    with `held_turns` and `candidate_turns`. A0 P5: the identity-held rows (`id-` episodes) are capped
 *    apart from the face-held ones, so one group may be ignored while the other is applied; when the
 *    session has identity-held rows the record also says which (`held_applied_face`,
 *    `held_applied_identity`) and how many were identity-held (`held_turns_identity`). Without them
 *    the record is exactly as before. Bookkeeping only: no verdict, score or status reads it.
 */
export type R1IntegrityExclusionReason = 'read_failed' | 'rows_missing' | 'count_unknown' | 'implausible';
export interface R1IntegrityExclusion {
  readonly reasons: readonly R1IntegrityExclusionReason[];
  /** `implausible` only: the role-play counts that made it so. */
  readonly implausible?: {
    readonly heldTurns: number;
    readonly candidateTurns: number;
    /** A0 P5, only when the session has identity-held rows: what each group did. */
    readonly groups?: { readonly heldAppliedFace: boolean; readonly heldAppliedIdentity: boolean; readonly heldTurnsIdentity: number };
  };
}

/** The integrity reads' retry waits after the first try (design F step 1). */
export const R1_INTEGRITY_READ_RETRY_MS: readonly number[] = Object.freeze([500, 1000, 2000]);
/** Utterance rows fewer than the count: re-read every 2 s for at most 20 s (design F step 2). */
export const R1_INTEGRITY_POLL_MS = 2000;
export const R1_INTEGRITY_POLL_MAX_MS = 20_000;
/** The utterance read's row cap. */
export const R1_INTEGRITY_UTTERANCE_LIMIT = 2000;
const R1_INTEGRITY_INTERVENTION_LIMIT = 1000;
/**
 * A single integrity read (the first, each retry, each poll re-read) that has not answered after this
 * long counts as a failed read: a half-open connection must never hang the run (the shared client sets
 * no fetch timeout). The abandoned request is left to settle on its own.
 */
export const R1_INTEGRITY_READ_TIMEOUT_MS = 5000;
/**
 * The most the integrity reads can add to a run (a bound, not a typical wait; the normal case adds
 * nothing): four tries of both tables, read side by side and each try bounded by the read timeout,
 * with the 0.5, 1 and 2 s waits between them (4 x 5 + 3.5 = 23.5 s); then the poll, whose budget of
 * 20 s counts its 2 s waits and its re-reads' time, so its last round can start just under 20 s and
 * add one more wait and one timed-out re-read (20 + 2 + 5 = 27 s). 50.5 s in all.
 *
 * It fits one lease: an `r1.assessment` claim holds a 600 s lease (`R1_RUNTIME_BOUNDS.jobLeaseSeconds`,
 * lib/r1/runtime.ts) that the runner renews every 200 s while the handler runs, and every attempt
 * (the last included) claims a fresh one. The wait comes before the first model call, so 50.5 s plus
 * a normal scoring time of about 240 s (run 0, then the parallel runs, each within the plan's 120 s
 * per-run target) ends inside a single lease even if no renewal lands (about 310 s to spare). A
 * NON-final attempt whose read still fails stops after the first 23.5 s (review S1), before any poll.
 */
export const R1_INTEGRITY_WORST_CASE_MS =
  (R1_INTEGRITY_READ_RETRY_MS.length + 1) * R1_INTEGRITY_READ_TIMEOUT_MS
  + R1_INTEGRITY_READ_RETRY_MS.reduce((sum, ms) => sum + ms, 0)
  + R1_INTEGRITY_POLL_MAX_MS + R1_INTEGRITY_POLL_MS + R1_INTEGRITY_READ_TIMEOUT_MS;

const realSleep = (ms: number): Promise<void> => new Promise((resolve) => { setTimeout(resolve, ms); });

/**
 * A timer that can be cancelled once the read it guards has answered. `lazy`: armed only for a read
 * still pending after the current turn of the event loop (the injected-wait test seam, so a test's
 * recorded waits only include a read that really hangs).
 */
interface R1ReadTimer {
  readonly lazy: boolean;
  start(ms: number): { readonly done: Promise<void>; cancel(): void };
}

/** Production: a real, unref'd timer, armed with the read and cleared as soon as it answers. */
const realReadTimer: R1ReadTimer = {
  lazy: false,
  start: (ms) => {
    let handle: ReturnType<typeof setTimeout> | undefined;
    const done = new Promise<void>((resolve) => {
      handle = setTimeout(resolve, ms);
      (handle as { unref?: () => void }).unref?.();
    });
    return { done, cancel: () => { if (handle !== undefined) clearTimeout(handle); } };
  },
};

/** Tests: the injected wait stands in for the timer (it cannot be cancelled, nor needs to be). */
const sleepReadTimer = (sleep: (ms: number) => Promise<void>): R1ReadTimer => ({
  lazy: true,
  start: (ms) => ({ done: sleep(ms), cancel: () => undefined }),
});

const READ_TIMED_OUT = Symbol('r1_integrity_read_timed_out');

/** `read`, or `READ_TIMED_OUT` when it has not answered within `ms`. */
async function withinReadTimeout<T>(read: Promise<T>, ms: number, timer: R1ReadTimer): Promise<T | typeof READ_TIMED_OUT> {
  if (timer.lazy) {
    const pending = Symbol('pending');
    const first = await Promise.race([read, new Promise<typeof pending>((resolve) => { setImmediate(() => resolve(pending)); })]);
    if (first !== pending) return first as T;
  }
  const armed = timer.start(ms);
  try {
    return await Promise.race<T | typeof READ_TIMED_OUT>([read, armed.done.then((): typeof READ_TIMED_OUT => READ_TIMED_OUT)]);
  } finally {
    armed.cancel();
  }
}

/** The waits and the clock the integrity reads use (see `R1AssessmentOptions.sleep`). */
interface R1IntegrityWaits {
  readonly sleep: (ms: number) => Promise<void>;
  readonly timer: R1ReadTimer;
  readonly clock: () => number;
}

export interface R1AssessmentResult {
  readonly sessionId: string;
  readonly roundId: string;
  readonly assessmentId: string;
  readonly recommendation: R1Recommendation;
  /** True when the gate passed and the three runs were trusted (gate + agreement + evidence all held). */
  readonly valid: boolean;
  /**
   * True when a verdict decided the round and acts (`p_valid` of `r1_attach_assessment`). With
   * `R1_VERDICT_ALWAYS_ACTS` on this is every scored interview, failed checks or not; off, it equals `valid`.
   */
  readonly decides: boolean;
  /** True when an existing assessment was adopted and the model was not called. */
  readonly reused: boolean;
  /** r1_attach_assessment status. */
  readonly attach: string;
  /** r1_apply_status_effect `status_write`, or the RPC status when it did not apply. */
  readonly statusWrite: string | null;
}

interface SessionRow {
  readonly id: string;
  readonly candidate_id: string;
  readonly role_id: string | null;
  readonly status: string;
  readonly terminal_reason: string | null;
  readonly interview_round_id: string | null;
  readonly mode: string;
}

interface StoredAssessment {
  readonly id: string;
  readonly revision: number;
  readonly recommendation: string | null;
  readonly overall_score: number | string | null;
  readonly raw: unknown;
}

/**
 * The stable code for "this session's consent was withdrawn, so it is not scored". Not a fault:
 * the queue handler completes the job without scoring instead of retrying it into the DLQ.
 */
export const R1_CONSENT_WITHDRAWN_CODE = 'r1_consent_withdrawn';

function fail(code: string): never {
  throw new Error(code);
}

function rawR1(raw: unknown): Record<string, unknown> {
  const r1 = (raw as { r1?: unknown } | null)?.r1;
  return r1 !== null && typeof r1 === 'object' ? (r1 as Record<string, unknown>) : {};
}

async function loadSession(client: R1DbClient, sessionId: string): Promise<SessionRow> {
  const { data, error } = await client
    .from('call_sessions')
    .select('id,candidate_id,role_id,status,terminal_reason,interview_round_id,mode')
    .eq('id', sessionId)
    .maybeSingle();
  if (error) fail('r1_session_read_error');
  if (!data) fail('r1_session_not_found');
  const session = data as SessionRow;
  if (!session.interview_round_id || session.mode !== 'browser') fail('r1_session_invalid');
  if (session.status === 'completed') return session;
  // A session that did not complete is scored only as a COUNTED attempt that ended `failed`
  // (see the header). Anything else (a live session, a cancelled or expired one, an uncounted
  // attempt) has no role-play to judge and is refused exactly as before.
  if (session.status !== 'failed') fail('r1_session_not_completed');
  const attempt = await loadAttempt(client, sessionId);
  if (!attempt.counted) fail('r1_session_not_completed');
  // A withdrawn consent stops all processing of the interview, a failed one included.
  if (!(await roundHasLiveConsent(client, session.interview_round_id))) fail(R1_CONSENT_WITHDRAWN_CODE);
  return session;
}

/**
 * The round's LIVE consent row (`withdrawn_at is null`; at most one exists, 0115), or null. The one
 * definition of "live" shared by the scorer and the recording gate (R1-REC). A read error throws
 * `r1_consent_read_error`.
 */
export async function loadRoundLiveConsent(
  client: R1DbClient,
  roundId: string,
): Promise<{ readonly id: string; readonly consents: unknown } | null> {
  const { data, error } = await client
    .from('interview_round_consents')
    .select('id,consents')
    .eq('round_id', roundId)
    .is('withdrawn_at', null)
    .limit(1);
  if (error) fail('r1_consent_read_error');
  return Array.isArray(data) && data.length > 0 ? (data[0] as { id: string; consents: unknown }) : null;
}

async function roundHasLiveConsent(client: R1DbClient, roundId: string): Promise<boolean> {
  return (await loadRoundLiveConsent(client, roundId)) !== null;
}

async function loadLatestAssessment(
  client: R1DbClient,
  sessionId: string,
): Promise<StoredAssessment | null> {
  const { data, error } = await client
    .from('assessments')
    .select('id,revision,recommendation,overall_score,raw')
    .eq('session_id', sessionId)
    .eq('schema_version', 2)
    .order('revision', { ascending: false })
    .limit(1);
  if (error) fail('r1_assessment_read_error');
  const rows = (data ?? []) as StoredAssessment[];
  return rows[0] ?? null;
}

function recommendationOf(value: string | null): R1Recommendation {
  return value === 'advance' || value === 'hold' || value === 'reject' ? value : 'human_review';
}

/** The stored assessment is a failure placeholder (no score); a re-run supersedes it. */
function isPlaceholder(stored: StoredAssessment): boolean {
  const outcome = rawR1(stored.raw).outcome;
  // `too_little_roleplay` is decided by the floor with no model call, like `no_candidate_speech`: a
  // re-run decides it again (and, with the switch off, scores it as before).
  return outcome === 'scoring_failed' || outcome === 'no_candidate_speech' || outcome === R1_TOO_LITTLE_ROLEPLAY;
}

type AuditMeta = Record<string, unknown>;

function buildAuditMeta(
  thresholds: R1Thresholds,
  settingsUpdatedAt: string | null,
  gate: { passed: boolean; failures: readonly string[] },
  outcome: string,
  extra: { runsAgree?: boolean; verdictPolicy?: R1VerdictPolicy } = {},
  deckFactsVersion?: string,
): AuditMeta {
  return {
    scorer_version: R1_SCORING_PROMPT_VERSION,
    rubric_version: R1_RUBRIC_VERSION,
    deck_facts_version: deckFactsVersion ?? r1DeckFactsVersion(),
    model: r1ScoringModel(),
    outcome,
    thresholds: {
      advance: thresholds.advance,
      hold: thresholds.hold,
      settings_updated_at: settingsUpdatedAt ?? 'unknown',
    },
    gate_passed: gate.passed,
    gate_failures: gate.failures.slice(0, 8),
    ...(extra.runsAgree === undefined ? {} : { runs_agree: extra.runsAgree }),
    // Which rule decided: `always_acts` (a failed check is a warning) or `gate` (the switch off).
    ...(extra.verdictPolicy === undefined ? {} : { verdict_policy: extra.verdictPolicy }),
  };
}

function provenance(now: Date): ReturnType<typeof createProvenance> {
  return createProvenance({
    provider: 'deepseek',
    requestedModel: r1ScoringModel(),
    workload: 'scoring',
    prompt_template_version: R1_SCORING_PROMPT_VERSION,
    timestamp: now.toISOString().replace(/\.\d{3}Z$/, 'Z'),
  });
}

interface PlaceholderInput {
  readonly sessionId: string;
  readonly candidateId: string;
  readonly scorecard: RoleScorecardVersion | null;
  readonly outcome: PlaceholderOutcome;
  readonly code: string;
  readonly revision: number;
  readonly supersedes: string | null;
  readonly gateFailures: readonly string[];
  /** `too_little_roleplay` only: the counts (and the checks) that put the role-play below the floor. */
  readonly quality?: R1AdministrationQuality;
  /** The integrity exclusion was incomplete (absent or null keeps the payload byte-identical). */
  readonly integrityExclusion?: R1IntegrityExclusion | null;
  readonly now: Date;
}

/** `raw.r1.integrity_exclusion`, only when the exclusion was incomplete (else nothing at all). */
function integrityExclusionField(value: R1IntegrityExclusion | null | undefined): Record<string, unknown> {
  if (!value) return {};
  return {
    integrity_exclusion: {
      complete: false,
      reasons: [...value.reasons],
      ...(value.implausible ? { held_turns: value.implausible.heldTurns, candidate_turns: value.implausible.candidateTurns } : {}),
      ...(value.implausible?.groups ? {
        held_applied_face: value.implausible.groups.heldAppliedFace,
        held_applied_identity: value.implausible.groups.heldAppliedIdentity,
        held_turns_identity: value.implausible.groups.heldTurnsIdentity,
      } : {}),
    },
  };
}

type PlaceholderOutcome = 'scoring_failed' | 'no_candidate_speech' | typeof R1_TOO_LITTLE_ROLEPLAY;

/**
 * Stable codes for the HTTP status DeepSeek answered with. The status used to be dropped, so a
 * 402 (balance exhausted), a 401 (bad key) and a 500 all read `deepseek_protocol` and the owner
 * test b58c7d9c dead-lettered with no way to tell which (RCA 2026-10-08). The queue handler
 * treats 429 and 5xx as provider unavailability (deferred) and everything else as a failure.
 */
export const R1_CODE_INSUFFICIENT_BALANCE = 'deepseek_insufficient_balance';
export const R1_CODE_AUTH = 'deepseek_auth';
export const R1_CODE_RATE_LIMITED = 'deepseek_rate_limited';
export const R1_CODE_SERVER_ERROR = 'deepseek_server_error';

/**
 * What an operator should do about a code, in words. Static text only: it never carries the
 * provider's response, the key or candidate text. Shown in the `human_review` placeholder.
 */
const OPERATOR_MESSAGES: Readonly<Record<string, string>> = {
  [R1_CODE_INSUFFICIENT_BALANCE]:
    'the DeepSeek balance is exhausted (HTTP 402); top up the DeepSeek account, and the job '
    + 'can be replayed after the top-up',
  [R1_CODE_AUTH]:
    'DeepSeek rejected the API key (HTTP 401/403); fix the DEEPSEEK_API_KEY secret, and the '
    + 'job can be replayed after the fix',
};

/** The operator-facing sentence for a code, or null when the code needs no explanation. */
export function r1OperatorMessage(code: string): string | null {
  return OPERATOR_MESSAGES[code] ?? null;
}

/** A human_review row with every metric `insufficient_evidence`: the shape the HR card renders. */
function buildPlaceholderPayload(input: PlaceholderInput): Record<string, unknown> {
  const operator = r1OperatorMessage(input.code);
  const turns = input.quality?.counts.qualifyingTurns;
  const reason = input.outcome === 'no_candidate_speech'
    ? 'The candidate said too little in the scored phases to assess; human review is required.'
    : input.outcome === R1_TOO_LITTLE_ROLEPLAY
      ? `There was not enough role-play to score (${turns ?? 'too few'} candidate role-play `
        + `turns of 3 or more words; at least ${R1_GATE_LIMITS.MIN_QUALIFYING_TURNS} are needed).`
    : operator
      ? `R1 scoring could not be completed because ${operator} (${input.code}); human review is required.`
      : `R1 scoring could not be completed (${input.code}); human review is required.`;
  const metricResults = (input.scorecard?.metrics ?? []).map((metric) => ({
    configMetricId: metric.id,
    score: null,
    evidenceStatus: 'insufficient_evidence',
    rationale: reason,
    evidenceRefs: [],
    metric,
  }));
  return {
    session_id: input.sessionId,
    candidate_id: input.candidateId,
    source: R1_ASSESSMENT_SOURCE,
    schema_version: 2,
    revision: input.revision,
    ...(input.supersedes ? { supersedes_assessment_id: input.supersedes } : {}),
    scorecard_version_id: input.scorecard?.id ?? null,
    metric_results: metricResults,
    score_scale_max: SCORE_MAX,
    weighted_score_5: null,
    scoring_status: 'incomplete_evidence',
    overall_score: null,
    recommendation: null,
    raw: {
      schemaVersion: 2,
      scorecardVersionId: input.scorecard?.id ?? null,
      revision: input.revision,
      status: 'incomplete_evidence',
      metricResults,
      scoreScaleMax: SCORE_MAX,
      weightedScore5: null,
      overallScore: null,
      recommendation: 'human_review',
      r1: {
        outcome: input.outcome,
        valid: false,
        code: input.code,
        gate: { passed: false, failures: input.gateFailures.slice(0, 16) },
        ...(input.quality ? { administration_quality: input.quality } : {}),
        versions: {
          scorer: R1_SCORING_PROMPT_VERSION,
          rubric: R1_RUBRIC_VERSION,
          deck_facts: r1DeckFactsVersion(),
        },
        ...integrityExclusionField(input.integrityExclusion),
      },
    },
    provenance: provenance(input.now),
  };
}

interface ScoredPayloadInput {
  readonly sessionId: string;
  readonly candidateId: string;
  readonly scorecard: RoleScorecardVersion;
  readonly outcome: R1ScoreOutcome;
  readonly recommendation: R1Recommendation;
  readonly valid: boolean;
  readonly policy: R1VerdictPolicy;
  readonly gate: { passed: boolean; failures: readonly string[] };
  readonly quality: unknown;
  readonly thresholds: R1Thresholds;
  readonly revision: number;
  readonly supersedes: string | null;
  readonly now: Date;
  /** M037 S06: staged sessions only; absent keeps the legacy payload byte-identical. */
  readonly stagedScore?: R1StagedScore;
  /** The integrity exclusion was incomplete (absent or null keeps the payload byte-identical). */
  readonly integrityExclusion?: R1IntegrityExclusion | null;
}

function buildScoredPayload(input: ScoredPayloadInput): Record<string, unknown> {
  const { outcome } = input;
  const metricResults = outcome.metricResults.map((result) => ({
    ...result,
    // The shared panel renders `evidenceRefs` strings; `evidence` carries them structured so
    // the player can seek to the turn.
    evidence: result.evidenceRefs.flatMap((ref) => {
      const parsed = parseEvidenceRef(ref);
      return parsed ? [{ turn_index: parsed.turnIndex, quote: parsed.quote }] : [];
    }),
  }));
  return {
    session_id: input.sessionId,
    candidate_id: input.candidateId,
    source: R1_ASSESSMENT_SOURCE,
    schema_version: 2,
    revision: input.revision,
    ...(input.supersedes ? { supersedes_assessment_id: input.supersedes } : {}),
    scorecard_version_id: input.scorecard.id,
    metric_results: metricResults,
    score_scale_max: SCORE_MAX,
    weighted_score_5: outcome.weightedScore5,
    scoring_status: outcome.scoringStatus,
    overall_score: outcome.overallScore,
    // chk_assessments_recommendation admits only advance|hold|reject; human_review is stored
    // NULL and preserved truthfully in `raw`.
    recommendation: input.recommendation === 'human_review' ? null : input.recommendation,
    raw: {
      schemaVersion: 2,
      scorecardVersionId: input.scorecard.id,
      revision: input.revision,
      status: outcome.scoringStatus,
      metricResults,
      scoreScaleMax: SCORE_MAX,
      weightedScore5: outcome.weightedScore5,
      overallScore: outcome.overallScore,
      recommendation: input.recommendation,
      r1: {
        outcome: 'scored',
        // The gate passed and the runs were trusted. False is a warning, not a withheld verdict,
        // under `verdict_policy` `always_acts` (lib/r1/verdict.ts).
        valid: input.valid,
        verdict_policy: input.policy,
        scored_recommendation: outcome.scoredRecommendation,
        gate: { passed: input.gate.passed, failures: input.gate.failures.slice(0, 16) },
        administration_quality: input.quality,
        agreement: { runs_agree: outcome.runsAgree, disagreement: outcome.disagreement },
        runs: outcome.runs,
        thresholds: { advance: input.thresholds.advance, hold: input.thresholds.hold },
        versions: {
          scorer: R1_SCORING_PROMPT_VERSION,
          rubric: R1_RUBRIC_VERSION,
          deck_facts: r1DeckFactsVersion(),
          model: r1ScoringModel(),
        },
        // M037 S06: the uncalibrated second score, beside (never instead of) the current one.
        ...(input.stagedScore ? { staged_score: input.stagedScore } : {}),
        ...integrityExclusionField(input.integrityExclusion),
      },
    },
    provenance: provenance(input.now),
  };
}

async function insertAssessment(
  client: R1DbClient,
  payload: Record<string, unknown>,
  sessionId: string,
): Promise<StoredAssessment> {
  const { data, error } = await client.from('assessments').insert(payload).select().single();
  if (!error && data) return data as StoredAssessment;
  // A concurrent run won the (session_id, revision) slot: adopt its row, never fail.
  if ((error as { code?: string } | null)?.code === '23505') {
    const winner = await loadLatestAssessment(client, sessionId);
    if (winner) return winner;
  }
  return fail('r1_assessment_insert_failed');
}

async function rpc(
  client: R1DbClient,
  fn: string,
  args: Record<string, unknown>,
  errorCode: string,
): Promise<Record<string, unknown>> {
  const { data, error } = await client.rpc(fn, args);
  if (error) fail(errorCode);
  return (data ?? {}) as Record<string, unknown>;
}

/**
 * Drive the two RPCs for an assessment. Both are idempotent once applied. Exported for the structured
 * path (lib/r1/structured/assessment.ts), which settles its rows through this same function.
 */
export async function settleRound(
  client: R1DbClient,
  args: {
    readonly roundId: string;
    readonly sessionId: string;
    readonly assessmentId: string;
    readonly recommendation: R1Recommendation;
    readonly overall: number | null;
    /** A verdict decided the round and acts (lib/r1/verdict.ts): `r1_attach_assessment`'s `p_valid`. */
    readonly decides: boolean;
    readonly audit: AuditMeta;
    readonly now: Date;
  },
): Promise<{ attach: string; statusWrite: string | null }> {
  const attached = await rpc(client, 'r1_attach_assessment', {
    p_round_id: args.roundId,
    p_session_id: args.sessionId,
    p_assessment_id: args.assessmentId,
    p_recommendation: args.recommendation,
    p_overall: args.overall,
    // 0122 carries the round's recommendation (and finality) only when p_valid is true: it is
    // "a verdict decided", which the owner's rule makes every scored verdict. The gate's own result
    // stays in `raw.r1.valid` and the audit's `gate_passed`.
    p_valid: args.decides,
    p_audit: args.audit,
    p_now: args.now.toISOString(),
  }, 'r1_attach_failed');
  const attachStatus = String(attached.status ?? 'unknown');
  if (attachStatus === 'superseded_by_newer') return { attach: attachStatus, statusWrite: null };
  if (attachStatus !== 'ok') fail(`r1_attach_${attachStatus}`.slice(0, 60));
  const applied = await rpc(client, 'r1_apply_status_effect', {
    p_round_id: args.roundId,
    p_assessment_id: args.assessmentId,
    p_recommendation: args.recommendation,
    p_audit: args.audit,
    p_now: args.now.toISOString(),
  }, 'r1_status_effect_failed');
  const appliedStatus = String(applied.status ?? 'unknown');
  if (appliedStatus === 'ok') {
    return { attach: attachStatus, statusWrite: String(applied.status_write ?? 'unknown') };
  }
  if (appliedStatus === 'already_applied') {
    return { attach: attachStatus, statusWrite: String(applied.status_write ?? 'unknown') };
  }
  // `superseded`: a newer attempt took the round between the two calls; nothing to apply.
  if (appliedStatus === 'superseded') return { attach: attachStatus, statusWrite: null };
  return fail(`r1_status_${appliedStatus}`.slice(0, 60));
}

/** The HTTP status a DeepSeek failure carries, when it is a real one. */
function deepseekHttpStatus(err: unknown): number | null {
  if (!(err instanceof DeepseekError)) return null;
  const status = err.status;
  return typeof status === 'number' && Number.isInteger(status) && status >= 100 && status <= 599
    ? status
    : null;
}

/**
 * The code for a non-2xx DeepSeek answer: 402 -> insufficient balance, 401/403 -> auth,
 * 429 -> rate limited, 5xx -> server error, any other status -> `deepseek_http_<status>`.
 * Null when the error carries no status (a 200 with an unusable body stays `deepseek_protocol`).
 */
function deepseekStatusCode(status: number | null): string | null {
  if (status === null) return null;
  if (status === 402) return R1_CODE_INSUFFICIENT_BALANCE;
  if (status === 401 || status === 403) return R1_CODE_AUTH;
  if (status === 429) return R1_CODE_RATE_LIMITED;
  if (status >= 500) return R1_CODE_SERVER_ERROR;
  return `deepseek_http_${status}`;
}

/** A stable, sanitized code for the queue/DLQ; never provider text, never candidate text. */
export function r1ErrorCode(err: unknown): string {
  if (err instanceof ScorecardValidationError) return err.code;
  if (err instanceof DeepseekError) {
    return deepseekStatusCode(deepseekHttpStatus(err)) ?? `deepseek_${err.category}`;
  }
  if (err instanceof ProviderError) return `provider_${err.message}`.slice(0, 63);
  if (err instanceof BusinessError) return 'deepseek_parse_error';
  const message = err instanceof Error ? err.message : '';
  return /^[a-z][a-z0-9_.:-]{2,63}$/.test(message) ? message : 'r1_assessment_failed';
}

export async function runR1Assessment(
  sessionId: string,
  options: R1AssessmentOptions = {},
): Promise<R1AssessmentResult> {
  const client = options.client ?? (supabase as unknown as R1DbClient);
  const now = options.now ?? ((): Date => new Date());
  const session = await loadSession(client, sessionId);
  const roundId = session.interview_round_id as string;

  // Structured Lexy bots (design v3, 6.4): a round pinned to a structured bot is scored by its own path.
  // Round data decides, never a switch. Every other round continues below exactly as before.
  // Review R5: one retry, then the code of a failed session read. Unlike an unreadable session, the
  // session is known here, so on the final attempt (unless the queue defers the job) the same
  // `scoring_failed` placeholder a final scoring failure leaves is written: no verdict, no status move,
  // a person reviews. Nothing is scored, so the interview type is never guessed; a later re-run
  // supersedes the placeholder.
  let pin: RoundPin;
  try {
    pin = await loadRoundPin(client, roundId, options.sleep ?? realSleep);
  } catch (err) {
    const code = r1ErrorCode(err);
    r1Log.warn('unknown_event', { error_category: 'r1_assessment_failed', rejection_reason: code });
    if (options.finalAttempt === true && options.willDefer?.(code) !== true) {
      try {
        await recordRoleplayScoringFailure(client, session, code, now);
      } catch {
        r1Log.warn('unknown_event', { error_category: 'r1_placeholder_failed' });
      }
    }
    throw new Error(code, { cause: err });
  }
  if (pin.versionId !== null) return runR1StructuredAssessment(structuredContext(client, session, roundId, pin, options));

  const existing = await loadLatestAssessment(client, sessionId);
  const settings = await loadSettings(client);
  if (existing && !isPlaceholder(existing)) {
    // Adopt: the model is never called again for a scored session.
    return adoptStored({ client, sessionId, roundId, stored: existing, settings, now });
  }

  const revision = (existing?.revision ?? 0) + 1;
  const supersedes = existing?.id ?? null;
  let scorecard: RoleScorecardVersion | null = null;
  let scoredInserted = false;
  // Known once the scoring inputs are read: carried by every row written after that point,
  // the final-attempt placeholder included.
  let integrityExclusion: R1IntegrityExclusion | null = null;

  try {
    const attempt = await loadAttempt(client, sessionId);
    scorecard = session.role_id ? await loadActiveRoleScorecard(client, session.role_id) : null;
    if (!scorecard) fail('r1_scorecard_missing');
    if (!r1ScorecardMatchesRubric(scorecard.metrics)) {
      // The role kept another scorecard (the 0089 default phone metrics, or a half-seeded R1
      // one). Scoring against it would write a gated recommendation from metrics that have no
      // R1 evidence phases and no integrity floor. No model call; HR reviews; never retried.
      if (existing && rawR1(existing.raw).code === SCORECARD_MISMATCH_CODE) {
        return await adoptStored({ client, sessionId, roundId, stored: existing, settings, now });
      }
      r1Log.warn('unknown_event', {
        error_category: 'r1_assessment_failed',
        rejection_reason: SCORECARD_MISMATCH_CODE,
      });
      return await persistPlaceholder({
        client, session, roundId, scorecard: null, existing, revision, supersedes,
        outcome: 'scoring_failed', code: SCORECARD_MISMATCH_CODE, settings,
        gateFailures: [SCORECARD_MISMATCH_CODE], now: now(),
      });
    }
    const loaded = await loadScoringInputs(client, session, {
      sleep: options.sleep ?? realSleep,
      timer: options.sleep ? sleepReadTimer(options.sleep) : realReadTimer,
      clock: () => now().getTime(),
    }, options.integrityReadTimeoutMs ?? R1_INTEGRITY_READ_TIMEOUT_MS, options.finalAttempt === true);
    integrityExclusion = loaded.integrityExclusion;
    const stats = computeTranscriptStats(loaded.turns);
    if (stats.evidenceEligibleCandidateTurns === 0) {
      // Nothing the candidate said can be scored: no model call, a human reviews the session.
      return await persistPlaceholder({
        client, session, roundId, scorecard, existing, revision, supersedes,
        outcome: 'no_candidate_speech', code: 'no_candidate_speech', settings,
        gateFailures: ['no_candidate_speech'], integrityExclusion, now: now(),
      });
    }
    const gateInputFor = (scoring: R1GateInput['scoring']): R1GateInput => ({
      transcript: stats,
      log: loaded.log,
      sessionStatus: session.status,
      terminalReason: session.terminal_reason,
      attemptOutcome: attempt.outcome,
      scoring,
      // M037 S06: the staged checks run only for an authenticated staged session, on RAW turns.
      ...(loaded.callMap.mode === 'staged_v1'
        ? { staged: { parsed: loaded.callMap, turns: loaded.rawTurns, sessionId: session.id } }
        : {}),
    });
    const alwaysActs = r1VerdictAlwaysActsEnabled();
    if (alwaysActs && r1BelowScoringFloor(stats.candidateRoleplayQualifyingTurns)) {
      // Too little role-play to score (owner 2026-12-02): no model call, no overall, no verdict, no
      // status effect. The session's own checks are recorded (scoring did not run, so it adds none).
      const floorInput = gateInputFor({ complete: true, runsAgree: true, evidenceValid: true });
      const floorGate = evaluateR1Gate(floorInput);
      return await persistPlaceholder({
        client, session, roundId, scorecard, existing, revision, supersedes,
        outcome: R1_TOO_LITTLE_ROLEPLAY, code: R1_TOO_LITTLE_ROLEPLAY, settings,
        gateFailures: [R1_TOO_LITTLE_ROLEPLAY, ...floorGate.failures],
        quality: describeAdministrationQuality(floorInput, floorGate),
        integrityExclusion,
        now: now(),
      });
    }
    const indiaPlaybook = r1IndiaPlaybookEnabled();
    const ikOffers = r1IkOffersEnabled();
    const outcome = await scoreR1Transcript(
      { infer: options.infer ?? createR1Infer(), sentinel: options.sentinel },
      {
        scorecard,
        roleTitle: loaded.roleTitle,
        turns: loaded.turns,
        log: loaded.log,
        stats,
        deckFacts: r1DeckFactsBlockFor(indiaPlaybook, ikOffers),
        indiaPlaybook,
        ikOffers,
        thresholds: settings.thresholds,
      },
    );
    const gateInput = gateInputFor({
      complete: outcome.complete,
      runsAgree: outcome.runsAgree,
      evidenceValid: outcome.evidenceValid,
    });
    const gate = evaluateR1Gate(gateInput);
    const quality = describeAdministrationQuality(gateInput, gate);
    // The owner's rule (lib/r1/verdict.ts): the scored verdict decides and acts; a failed check is a
    // warning recorded beside it (`valid` false), never a reason to withhold it. Off: the old gate.
    const { recommendation, valid, decides, policy } = decideR1Verdict({
      alwaysActs, gatePassed: gate.passed, trusted: outcome.recommendation, scored: outcome.scoredRecommendation,
    });
    const stored = await insertAssessment(client, buildScoredPayload({
      sessionId,
      candidateId: session.candidate_id,
      scorecard,
      outcome,
      recommendation,
      valid,
      policy,
      gate,
      quality,
      thresholds: settings.thresholds,
      revision,
      supersedes,
      now: now(),
      ...(loaded.callMap.mode === 'staged_v1'
        // A staged administration failure (a stage missed, a move undelivered, an early learner price,
        // an unauthorized reveal, a bad reference) withholds the second score's total; see staged-score.ts.
        ? { stagedScore: computeStagedScoreSafely(loaded.callMap, loaded.rawTurns, session.id, gate.failures) }
        : {}),
      integrityExclusion,
    }), sessionId);
    // From here the scored row is the truth. A settlement failure must not stack a placeholder
    // over it on the final attempt (see the catch).
    scoredInserted = true;
    const settled = await settleRound(client, {
      roundId,
      sessionId,
      assessmentId: stored.id,
      recommendation,
      overall: outcome.overallScore,
      decides,
      audit: buildAuditMeta(settings.thresholds, settings.updatedAt, gate, 'scored', {
        runsAgree: outcome.runsAgree,
        verdictPolicy: policy,
      }),
      now: now(),
    });
    return {
      sessionId,
      roundId,
      assessmentId: stored.id,
      recommendation,
      valid,
      decides,
      reused: false,
      attach: settled.attach,
      statusWrite: settled.statusWrite,
    };
  } catch (err) {
    const code = r1ErrorCode(err);
    const httpStatus = deepseekHttpStatus(err);
    r1Log.warn('unknown_event', {
      error_category: 'r1_assessment_failed',
      rejection_reason: code,
      ...(httpStatus === null ? {} : { http_status: httpStatus }),
    });
    // A job the handler is about to DEFER is still alive and will be scored on a later claim:
    // recording "scoring failed" for it would put a wrong, HR-visible outcome on a candidate
    // whose score is merely late (and the row would disagree with the queue). Only a failure
    // that ends the job, the DLQ path, leaves the placeholder.
    const deferring = options.willDefer?.(code) === true;
    if (options.finalAttempt === true && !deferring) {
      // Last attempt: leave HR a "needs human review" record before the job dead-letters,
      // unless a scored row already exists (its settlement failed): that row stays the truth
      // and a DLQ replay re-drives the settlement. Best effort: a failure here must not mask
      // the original code.
      try {
        if (!existing && !scoredInserted) {
          await persistPlaceholder({
            client, session, roundId, scorecard, existing, revision, supersedes,
            outcome: 'scoring_failed', code, settings,
            gateFailures: ['scoring_failed'], integrityExclusion, now: now(),
          });
        }
      } catch {
        r1Log.warn('unknown_event', { error_category: 'r1_placeholder_failed' });
      }
    }
    throw new Error(code, { cause: err });
  }
}

/**
 * Record the `scoring_failed` placeholder for a job that is ending without a score, from OUTSIDE
 * `runR1Assessment`: the queue guard calls it when a FINAL-attempt deferral did not commit, so the
 * job is about to be dead-lettered by its lease expiry with nothing for HR to see
 * (`createR1FinalDeferralGuard`). The same placeholder the final-attempt catch above writes, with
 * the same `code`.
 *
 * No-op (`exists`) when the session already has any v2 assessment, scored or a placeholder: a
 * stored row is the truth, never stacked over. Throws on a database error; the caller treats this
 * as best effort. No model call.
 */
export async function recordR1ScoringFailure(
  sessionId: string,
  code: string,
  options: { readonly client?: R1DbClient; readonly now?: () => Date } = {},
): Promise<'recorded' | 'exists'> {
  const client = options.client ?? (supabase as unknown as R1DbClient);
  const now = options.now ?? ((): Date => new Date());
  const session = await loadSession(client, sessionId);
  // Structured Lexy bots: the same placeholder, in the structured shape (no role scorecard metrics).
  let pin: RoundPin;
  try {
    pin = await loadRoundPin(client, session.interview_round_id as string, realSleep);
  } catch {
    // Review R5: the pin cannot be read; the placeholder is still written (a re-run supersedes it).
    return recordRoleplayScoringFailure(client, session, code, now);
  }
  if (pin.versionId !== null) {
    return recordR1StructuredScoringFailure(
      structuredContext(client, session, session.interview_round_id as string, pin, { client, now }), code, now);
  }
  return recordRoleplayScoringFailure(client, session, code, now);
}

/**
 * The `scoring_failed` placeholder (see `recordR1ScoringFailure`): nothing when the session already
 * has a v2 assessment. Also written when the round's pin cannot be read on the final attempt (review
 * R5), from the run itself or the queue guard's path; a structured re-run supersedes it, as any
 * placeholder.
 */
async function recordRoleplayScoringFailure(
  client: R1DbClient,
  session: SessionRow,
  code: string,
  now: () => Date,
): Promise<'recorded' | 'exists'> {
  const sessionId = session.id;
  const existing = await loadLatestAssessment(client, sessionId);
  if (existing) return 'exists';
  const settings = await loadSettings(client);
  const loaded = session.role_id ? await loadActiveRoleScorecard(client, session.role_id) : null;
  // Only the exact R1 scorecard is shown on the HR card, as everywhere else in this file.
  const scorecard = loaded && r1ScorecardMatchesRubric(loaded.metrics) ? loaded : null;
  await persistPlaceholder({
    client, session, roundId: session.interview_round_id as string, scorecard, existing: null,
    revision: 1, supersedes: null, outcome: 'scoring_failed', code, settings,
    gateFailures: ['scoring_failed'], now: now(),
  });
  return 'recorded';
}

const SCORECARD_MISMATCH_CODE = 'r1_scorecard_mismatch';

/**
 * Re-drive the two RPCs for a stored assessment without calling the model. Both are
 * idempotent once applied, so this is safe to repeat (a retry, a DLQ replay, a duplicate job).
 */
async function adoptStored(args: {
  readonly client: R1DbClient;
  readonly sessionId: string;
  readonly roundId: string;
  readonly stored: StoredAssessment;
  readonly settings: Settings;
  readonly now: () => Date;
}): Promise<R1AssessmentResult> {
  const { stored } = args;
  const r1 = rawR1(stored.raw);
  const versions = r1.versions;
  const deckFacts = versions && typeof versions === 'object'
    ? (versions as Record<string, unknown>).deck_facts
    : undefined;
  const recommendation = recommendationOf(stored.recommendation);
  const valid = r1.valid === true;
  // What the stored row decided, never re-decided now: a row the owner's rule wrote
  // (`verdict_policy` `always_acts`) decides with its column; an older row only when it was valid.
  // So re-driving an older, gate-failed row never makes it act retroactively.
  const policy: R1VerdictPolicy = r1.verdict_policy === 'always_acts' ? 'always_acts' : 'gate';
  const decides = recommendation !== 'human_review' && (valid || policy === 'always_acts');
  const overall = stored.overall_score === null ? null : Number(stored.overall_score);
  const settled = await settleRound(args.client, {
    roundId: args.roundId,
    sessionId: args.sessionId,
    assessmentId: stored.id,
    recommendation,
    overall: overall !== null && Number.isFinite(overall) ? overall : null,
    decides,
    audit: buildAuditMeta(
      args.settings.thresholds,
      args.settings.updatedAt,
      { passed: valid, failures: [] },
      'reused',
      policy === 'always_acts' ? { verdictPolicy: policy } : {},
      typeof deckFacts === 'string' && deckFacts.trim() ? deckFacts : undefined,
    ),
    now: args.now(),
  });
  return {
    sessionId: args.sessionId,
    roundId: args.roundId,
    assessmentId: stored.id,
    recommendation,
    valid,
    decides,
    reused: true,
    attach: settled.attach,
    statusWrite: settled.statusWrite,
  };
}

interface Settings {
  readonly thresholds: R1Thresholds;
  readonly updatedAt: string | null;
}

async function loadSettings(client: R1DbClient): Promise<Settings> {
  const { data, error } = await client
    .from('r1_settings')
    .select('advance_threshold,hold_threshold,updated_at')
    .eq('singleton', true)
    .maybeSingle();
  if (error || !data) fail('r1_settings_read_error');
  const row = data as {
    advance_threshold: unknown;
    hold_threshold: unknown;
    updated_at: string | null;
  };
  return {
    thresholds: parseR1Thresholds(row.advance_threshold, row.hold_threshold),
    updatedAt: typeof row.updated_at === 'string' ? row.updated_at : null,
  };
}

async function loadAttempt(
  client: R1DbClient,
  sessionId: string,
): Promise<{ outcome: string | null; counted: boolean }> {
  const { data, error } = await client
    .from('interview_round_attempts')
    .select('round_id,attempt_number,outcome,counted')
    .eq('session_id', sessionId)
    .maybeSingle();
  if (error) fail('r1_attempt_read_error');
  if (!data) fail('r1_attempt_missing');
  const row = data as { outcome: unknown; counted?: unknown };
  return {
    outcome: typeof row.outcome === 'string' ? row.outcome : null,
    counted: row.counted === true,
  };
}

/** One read of an integrity table's exclusion columns: the rows, or null when the read failed. */
async function readIntegrityRows(
  client: R1DbClient,
  table: 'r1_integrity_interventions' | 'r1_integrity_utterances',
  columns: string,
  sessionId: string,
  limit: number,
): Promise<unknown[] | null> {
  try {
    const { data, error } = await client.from(table).select(columns).eq('session_id', sessionId).limit(limit);
    if (error) return null;
    if (data === null || data === undefined) return [];
    return Array.isArray(data) ? (data as unknown[]) : null;
  } catch {
    return null;
  }
}

/** One integrity read raced against its timer: the rows, null when it failed, and its cost in ms. */
async function timedIntegrityRead(
  read: () => Promise<unknown[] | null>,
  ms: number,
  waits: R1IntegrityWaits,
): Promise<{ rows: unknown[] | null; costMs: number }> {
  const started = waits.clock();
  const answer = await withinReadTimeout(read(), ms, waits.timer);
  if (answer === READ_TIMED_OUT) return { rows: null, costMs: ms };
  return { rows: answer, costMs: Math.max(0, waits.clock() - started) };
}

/**
 * The integrity rows the scorer input leaves out, read so that nothing here can dead-letter or
 * withhold a verdict (design F, X2; the owner's rule; only a NON-final attempt whose read still failed
 * fails, to be retried, review S1): one read of both tables side by side, then
 * retries after 0.5, 1 and 2 s for whichever failed; when the session facts say `count` utterances
 * were posted and fewer were read, a re-read every 2 s within a 20 s poll budget. Every read is raced
 * against `readTimeoutMs`; one that has not answered by then counts as failed (a hung connection
 * never hangs the run). The poll budget counts its waits and its reads' time (a timed-out re-read
 * costs the full timeout), and no new wait starts once 20 s are spent. Then it ALWAYS returns what it
 * has (the exact-text backstop still applies) and, when that may be incomplete, the closed reasons
 * why. Worst case: `R1_INTEGRITY_WORST_CASE_MS` (50.5 s).
 */
async function loadIntegrityExclusionRows(
  client: R1DbClient,
  sessionId: string,
  count: number | null,
  waits: R1IntegrityWaits,
  readTimeoutMs: number,
  finalAttempt: boolean,
): Promise<{ interventions: unknown[]; utterances: unknown[]; exclusion: R1IntegrityExclusion | null }> {
  const readInterventions = () => readIntegrityRows(
    client, 'r1_integrity_interventions', R1_INTEGRITY_EXCLUSION_COLUMNS, sessionId, R1_INTEGRITY_INTERVENTION_LIMIT);
  const readUtterances = () => readIntegrityRows(
    client, 'r1_integrity_utterances', R1_INTEGRITY_UTTERANCE_COLUMNS, sessionId, R1_INTEGRITY_UTTERANCE_LIMIT);
  let interventions: unknown[] | null = null;
  let utterances: unknown[] | null = null;
  for (let retry = 0; ; retry += 1) {
    type Timed = Awaited<ReturnType<typeof timedIntegrityRead>> | null;
    const [i, u]: [Timed, Timed] = await Promise.all([
      interventions === null ? timedIntegrityRead(readInterventions, readTimeoutMs, waits) : null,
      utterances === null ? timedIntegrityRead(readUtterances, readTimeoutMs, waits) : null,
    ]);
    if (i) interventions = i.rows;
    if (u) utterances = u.rows;
    if ((interventions !== null && utterances !== null) || retry >= R1_INTEGRITY_READ_RETRY_MS.length) break;
    await waits.sleep(R1_INTEGRITY_READ_RETRY_MS[retry]!);
  }
  // Review S1: as on main, a read that still failed (or timed out) fails a NON-final attempt with
  // `r1_integrity_read_error`, so the queue retries the job later; only the final attempt scores
  // with what was read (the exact-text backstop still applies) and records `read_failed`, instead of
  // main's `scoring_failed` placeholder. Failed before any poll, so a retried attempt costs at most
  // the four reads and their 3.5 s of waits.
  if ((interventions === null || utterances === null) && !finalAttempt) fail('r1_integrity_read_error');
  const reasons: R1IntegrityExclusionReason[] = [];
  if (interventions === null || utterances === null) reasons.push('read_failed');
  // Review S2: the count is of DISTINCT (speaker, transcript_turn_index) rows, so it is compared
  // with the distinct keys read, never with a raw row count.
  let stored = utterances === null ? 0 : r1IntegrityDistinctUtterances(utterances);
  if (utterances !== null && count !== null && stored < count) {
    // The voice posts as it speaks, so the last rows may land after the session ended. A count above
    // the read's cap can never be met, so it is not waited for.
    if (count <= R1_INTEGRITY_UTTERANCE_LIMIT) {
      let spent = 0;
      while (spent < R1_INTEGRITY_POLL_MAX_MS && stored < count) {
        await waits.sleep(R1_INTEGRITY_POLL_MS);
        const again = await timedIntegrityRead(readUtterances, readTimeoutMs, waits);
        spent += R1_INTEGRITY_POLL_MS + again.costMs;
        // Rows are append-only: a failed re-read keeps what was read, never a smaller set.
        const againStored = again.rows === null ? -1 : r1IntegrityDistinctUtterances(again.rows);
        if (again.rows !== null && againStored >= stored) {
          utterances = again.rows;
          stored = againStored;
        }
      }
    }
    if (stored < count) reasons.push('rows_missing');
  }
  if (utterances !== null && utterances.length > 0 && count === null) reasons.push('count_unknown');
  return {
    interventions: interventions ?? [],
    utterances: utterances ?? [],
    exclusion: reasons.length === 0 ? null : { reasons },
  };
}

async function loadScoringInputs(
  client: R1DbClient, session: SessionRow, waits: R1IntegrityWaits, readTimeoutMs: number, finalAttempt: boolean,
) {
  const { data: turnRows, error: turnError } = await client
    .from('transcript_turns')
    .select('turn_index,speaker,text,phase,interrupted')
    .eq('session_id', session.id)
    .eq('is_gate', false)
    .order('turn_index', { ascending: true });
  if (turnError) fail('r1_transcript_read_error');
  const { data: logRows, error: logError } = await client
    .from('r1_admin_log')
    .select('event_type,turn_index,family_id,payload,created_at')
    .eq('session_id', session.id)
    .order('created_at', { ascending: true })
    .limit(2000);
  if (logError) fail('r1_admin_log_read_error');
  const adminRows = (logRows ?? []) as R1AdminLogRow[];
  // M044 S02 (design 6.3) and Lexy vision (0219): the turn indexes of Lexy's integrity checks and of
  // her face and camera lines (with the candidate turns held meanwhile), left out of the scorer input
  // below. Read for every session whatever the switches say now (a session scored after a switch was
  // turned off may still hold them); none for every session that never had one. NEVER BLOCKING
  // (design F, X2): a failed or short read is retried and waited for within a bound, then (a failed
  // read on a non-final attempt excepted, review S1) scored with what was read plus the exact-text
  // backstop, and the gap is recorded beside the verdict.
  const integrity = await loadIntegrityExclusionRows(
    client, session.id, r1IntegrityUtteranceCount(adminRows), waits, readTimeoutMs, finalAttempt);
  // The name is read to take it out of the scorer's input, so an unread name must not pass as "no name".
  const { data: candidate, error: candidateError } = await client
    .from('candidates')
    .select('name')
    .eq('id', session.candidate_id)
    .maybeSingle();
  if (candidateError) fail('r1_candidate_read_error');
  const { data: role, error: roleError } = session.role_id
    ? await client.from('roles').select('title').eq('id', session.role_id).maybeSingle()
    : { data: null, error: null };
  // The title only helps the scorer: worth another attempt, not worth a round without a verdict.
  if (roleError && !finalAttempt) fail('r1_role_read_error');
  const candidateName = typeof (candidate as { name?: unknown } | null)?.name === 'string'
    ? ((candidate as { name: string }).name)
    : null;
  const rows = (turnRows ?? []) as R1TurnRow[];
  // M037 S06, mode first: the authenticated worker rows decide staged or legacy before any mask
  // or gate, so a staged session's outcome sentences are masked from the scorer's input. Legacy
  // calls `maskR1Turns` exactly as before.
  const callMap: R1ParsedCallMap = parseR1CallMap(
    adminRows.map((row) => ({ session_id: session.id, event_type: row.event_type, payload: row.payload })),
    session.id,
  );
  // Indexes unchanged: rows are only left out, so `rawTurns` (below) and the quote checks still hold.
  // Review M3: utterance rows that name no row, or the other speaker, are ignored and counted; held
  // turns beyond a plausible share are not left out at all, and the run records `implausible`.
  const scored = r1IntegrityTurnsToScore(rows, integrity.interventions, integrity.utterances);
  const parsedTurns = toR1Turns(scored.rows);
  // A0 P5: with identity-held rows, one group may be ignored while the other applied; say which.
  const identityHeld = integrity.utterances.some((row) => typeof row === 'object' && row !== null
    && (row as Record<string, unknown>).speaker === 'candidate'
    && r1IntegrityIdentityEpisode((row as Record<string, unknown>).episode_id));
  const heldGroups = identityHeld
    ? {
      heldAppliedFace: scored.audit.heldAppliedFace,
      heldAppliedIdentity: scored.audit.heldAppliedIdentity,
      heldTurnsIdentity: scored.audit.heldTurnsIdentity,
    }
    : undefined;
  const integrityExclusion: R1IntegrityExclusion | null = scored.audit.heldApplied
    ? integrity.exclusion
    : {
      reasons: [...(integrity.exclusion?.reasons ?? []), 'implausible'],
      implausible: {
        heldTurns: scored.audit.heldTurns,
        candidateTurns: scored.audit.candidateTurns,
        ...(heldGroups === undefined ? {} : { groups: heldGroups }),
      },
    };
  if (integrityExclusion) {
    const groups = integrityExclusion.implausible?.groups;
    r1Log.warn('unknown_event', {
      error_category: 'r1_integrity_exclusion_incomplete',
      // Closed words only; with identity-held rows, which group was applied and which ignored.
      rejection_reason: integrityExclusion.reasons.join(':') + (groups === undefined ? ''
        : `:face_${groups.heldAppliedFace ? 'applied' : 'ignored'}:identity_${groups.heldAppliedIdentity ? 'applied' : 'ignored'}`),
    });
  }
  if (scored.audit.unknownIndex > 0 || scored.audit.speakerMismatch > 0) {
    // Closed words and two counts only: never an index or a line.
    r1Log.warn('unknown_event', {
      error_category: 'r1_integrity_utterances_ignored',
      rejection_reason: `unknown_index:${scored.audit.unknownIndex}:speaker_mismatch:${scored.audit.speakerMismatch}`,
    });
  }
  // Raw rows stay private to this service: the staged gate, quote offsets and score references
  // are validated against the stored text, never against a masked or re-spaced string.
  const rawTurns: R1RawEvidenceTurn[] = rows.flatMap((row) => (
    Number.isSafeInteger(row.turn_index) && typeof row.text === 'string'
      ? [{ session_id: session.id, turn_index: row.turn_index, speaker: row.speaker, phase: row.phase, text: row.text }]
      : []));
  return {
    turns: callMap.mode === 'staged_v1'
      ? maskR1Turns(parsedTurns, candidateName, 'staged_v1', r1SpokenOutcomeTurns(callMap.map))
      : maskR1Turns(parsedTurns, candidateName),
    rawTurns,
    callMap,
    log: parseR1AdministrationLog(adminRows),
    roleTitle: typeof (role as { title?: unknown } | null)?.title === 'string'
      ? ((role as { title: string }).title)
      : 'the role',
    integrityExclusion,
  };
}

// ── Structured Lexy bots (design v3, 6.4) ───────────────────────────────────────────────────────

/** Review R5: the pause before the one retry of the round's pin read. */
export const R1_ROUND_PIN_RETRY_MS = 500;

interface RoundPin {
  readonly botId: string | null;
  readonly versionId: string | null;
}

/**
 * The round's structured pin (`r1_bot_id`, `r1_bot_version_id`). A role-play round has neither (null,
 * null) and is scored exactly as before. A read error is retried once after a short pause (review R5);
 * a second one throws `r1_session_read_error`, the code and path of a failed session read, before
 * anything is written, so the queue retries: a round that may be pinned is never scored as the mock call.
 */
async function loadRoundPin(client: R1DbClient, roundId: string, sleep: (ms: number) => Promise<void>): Promise<RoundPin> {
  let data: unknown = null;
  for (let attempt = 0; ; attempt += 1) {
    let failed: boolean;
    try {
      const answer = await client
        .from('interview_rounds')
        .select('r1_bot_id,r1_bot_version_id')
        .eq('id', roundId)
        .maybeSingle();
      failed = Boolean(answer.error);
      data = answer.data;
    } catch {
      failed = true;
    }
    if (!failed) break;
    // Review R5: one retry after a short pause, then the stable code.
    if (attempt >= 1) fail('r1_session_read_error');
    await sleep(R1_ROUND_PIN_RETRY_MS);
  }
  const row = (data ?? {}) as { r1_bot_id?: unknown; r1_bot_version_id?: unknown };
  return {
    botId: typeof row.r1_bot_id === 'string' && row.r1_bot_id !== '' ? row.r1_bot_id : null,
    versionId: typeof row.r1_bot_version_id === 'string' && row.r1_bot_version_id !== '' ? row.r1_bot_version_id : null,
  };
}

/**
 * The integrity exclusion of a structured session: the same reads, retries and backstop as the
 * role-play (`loadIntegrityExclusionRows`), with the structured phase sets (M10): the held-turn cap
 * counts `qualify` and `core`, and the scored phases are `intro`, `qualify`, `core`, `wrapup`.
 */
async function loadStructuredIntegrity(
  client: R1DbClient,
  sessionId: string,
  rows: readonly StructuredTurnRow[],
  adminRows: readonly unknown[],
  waits: R1IntegrityWaits,
  readTimeoutMs: number,
  finalAttempt: boolean,
): Promise<{ rows: StructuredTurnRow[]; exclusion: R1IntegrityExclusion | null }> {
  const integrity = await loadIntegrityExclusionRows(
    client, sessionId, r1IntegrityUtteranceCount(adminRows), waits, readTimeoutMs, finalAttempt);
  const scored = r1IntegrityTurnsToScore(rows, integrity.interventions, integrity.utterances, R1_STRUCTURED_INTEGRITY_PHASES);
  if (scored.audit.heldApplied) return { rows: scored.rows, exclusion: integrity.exclusion };
  const identityHeld = integrity.utterances.some((row) => typeof row === 'object' && row !== null
    && (row as Record<string, unknown>).speaker === 'candidate'
    && r1IntegrityIdentityEpisode((row as Record<string, unknown>).episode_id));
  return {
    rows: scored.rows,
    exclusion: {
      reasons: [...(integrity.exclusion?.reasons ?? []), 'implausible'],
      implausible: {
        heldTurns: scored.audit.heldTurns,
        candidateTurns: scored.audit.candidateTurns,
        ...(identityHeld ? {
          groups: {
            heldAppliedFace: scored.audit.heldAppliedFace,
            heldAppliedIdentity: scored.audit.heldAppliedIdentity,
            heldTurnsIdentity: scored.audit.heldTurnsIdentity,
          },
        } : {}),
      },
    },
  };
}

/** What the structured path gets from this service: the session, the pin and the database helpers. */
function structuredContext(
  client: R1DbClient,
  session: SessionRow,
  roundId: string,
  pin: RoundPin,
  options: R1AssessmentOptions,
): StructuredAssessmentContext {
  const now = options.now ?? ((): Date => new Date());
  const waits: R1IntegrityWaits = {
    sleep: options.sleep ?? realSleep,
    timer: options.sleep ? sleepReadTimer(options.sleep) : realReadTimer,
    clock: () => now().getTime(),
  };
  return {
    client,
    session: {
      id: session.id,
      candidate_id: session.candidate_id,
      status: session.status,
      terminal_reason: session.terminal_reason,
    },
    roundId,
    botId: pin.botId,
    botVersionId: pin.versionId as string,
    options,
    helpers: {
      loadLatest: () => loadLatestAssessment(client, session.id),
      insert: (payload) => insertAssessment(client, payload, session.id),
      settle: (args) => settleRound(client, args),
      integrity: (rows, adminRows, finalAttempt) => loadStructuredIntegrity(
        client, session.id, rows, adminRows, waits, options.integrityReadTimeoutMs ?? R1_INTEGRITY_READ_TIMEOUT_MS, finalAttempt),
      integrityField: (value) => integrityExclusionField(value),
      errorCode: (err) => r1ErrorCode(err),
      httpStatus: (err) => deepseekHttpStatus(err),
    },
  };
}

async function persistPlaceholder(args: {
  readonly client: R1DbClient;
  readonly session: SessionRow;
  readonly roundId: string;
  readonly scorecard: RoleScorecardVersion | null;
  readonly existing: StoredAssessment | null;
  readonly revision: number;
  readonly supersedes: string | null;
  readonly outcome: PlaceholderOutcome;
  readonly code: string;
  readonly settings: Settings;
  readonly gateFailures: readonly string[];
  readonly quality?: R1AdministrationQuality;
  readonly integrityExclusion?: R1IntegrityExclusion | null;
  readonly now: Date;
}): Promise<R1AssessmentResult> {
  const stored = await insertAssessment(args.client, buildPlaceholderPayload({
    sessionId: args.session.id,
    candidateId: args.session.candidate_id,
    scorecard: args.scorecard,
    outcome: args.outcome,
    code: args.code,
    revision: args.revision,
    supersedes: args.supersedes,
    gateFailures: args.gateFailures,
    ...(args.quality ? { quality: args.quality } : {}),
    integrityExclusion: args.integrityExclusion ?? null,
    now: args.now,
  }), args.session.id);
  const settled = await settleRound(args.client, {
    roundId: args.roundId,
    sessionId: args.session.id,
    assessmentId: stored.id,
    recommendation: 'human_review',
    overall: null,
    decides: false,
    audit: buildAuditMeta(
      args.settings.thresholds,
      args.settings.updatedAt,
      { passed: false, failures: args.gateFailures },
      args.outcome,
    ),
    now: args.now,
  });
  return {
    sessionId: args.session.id,
    roundId: args.roundId,
    assessmentId: stored.id,
    recommendation: 'human_review',
    valid: false,
    decides: false,
    reused: false,
    attach: settled.attach,
    statusWrite: settled.statusWrite,
  };
}
