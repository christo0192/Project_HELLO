/**
 * ashby/orchestration.ts — disabled-by-default workflow orchestrators that
 * COMPOSE the pure domain modules (workflow / resume-fetch / resume-ingestion /
 * invite-delivery / scorecard) with injected persistence + client seams into
 * the four executable stages of the Ashby screening workflow:
 *
 *   1. runImport            — re-read application.info → decideImport → resolve
 *                             identity → create/reuse link → seed ingestion +
 *                             per-mode invite delivery ops.
 *   2. runIngestionJob      — file.info → SSRF-hardened ephemeral fetch → scan →
 *                             parse → structure, advancing the ingestion state
 *                             machine through the durable store.
 *   3. runInviteDelivery    — issue/reuse one active invite; manual channel is a
 *                             token-free recruiter reissue link; email is
 *                             provider-gated; delivery is an idempotent op.
 *   4. runScorecardStageSaga— scorecard_write (idempotent by marker) → persist
 *                             external anchor → stage_move ONLY if still at the
 *                             mapped AI stage; human move cancels; scorecard
 *                             success + stage failure retries the stage only; no
 *                             auto-reject.
 *
 * Every side effect goes through an injected seam (`WorkflowStores`,
 * `ApplicationReader`, gates), so the whole matrix — including every failure
 * branch — is driven by synthetic adapters with zero real network/DB/provider.
 * Real Ashby mutations + email remain gated OFF; the code paths are complete.
 */

import { decideImport, type MappingActivity, type ApplicationView, type ImportDecision } from './workflow.js';
import { extractApplicationInfo } from './extractors.js';
import { runResumeIngestion, type IngestionPorts, type IngestionOutcome } from './resume-ingestion.js';
import {
  channelsForMode,
  decideInviteIssue,
  buildManualDelivery,
  decideEmailSend,
  inviteDeliveryOperationKey,
  type DeliveryMode,
  type ActiveInviteView,
  type EmailProviderState,
} from './invite-delivery.js';
import { buildScorecard, type ScorecardSource, type ScorecardScale } from './scorecard.js';
import { hasThinCallLine, thinScorecardsEnabled, THIN_MARK_MISSING } from './thin-scorecard.js';
import type { AshbyResult, OpaqueRecord } from './types.js';
import { createLogger } from '../../lib/logger.js';
import { matchColdLane, type ColdLane, type LinkRouting, type RoutingControl } from './routing-lanes.js';

/**
 * Metadata only: fixed categories and codes, never an identifier. The same
 * channel the runtime handlers log on, so an import's lines sit beside its
 * queue events.
 */
const logger = createLogger('ashby-runtime');

// ── Injected seams ───────────────────────────────────────────────────────────

/** Narrow reader over the authoritative Ashby application/candidate APIs. */
export interface ApplicationReader {
  applicationInfo<T = OpaqueRecord>(applicationId: string): Promise<AshbyResult<T>>;
  /**
   * Optional for synthetic adapters; the production client implements it.
   * Ashby may expose an attached resume only on candidate.info, not
   * application.info, so imports use this as an authoritative fallback.
   */
  candidateInfo?<T = OpaqueRecord>(candidateId: string): Promise<AshbyResult<T>>;
}

/**
 * 0130 + 0144: how an Ashby application is screened, in the order of the
 * links' `intake_type` CHECK (0144 §1). Every link this pipeline creates
 * starts as `resume_parsing`; only `apply_ashby_candidate_profile` stamps
 * `phone_parsing`, and never flips it back (ADR-0018). `r1_public_booking`
 * is written only by the M035 public booking import (an application the
 * public R1 booking page imported on the spot) and never changes (0144 §2):
 * this pipeline never re-imports, ingests or profiles such a link.
 */
export const ASHBY_INTAKE_TYPES = Object.freeze(['resume_parsing', 'phone_parsing', 'r1_public_booking'] as const);
export type AshbyIntakeType = (typeof ASHBY_INTAKE_TYPES)[number];

/**
 * The two intakes Christy screens (0130). The phone-screening RPCs and every
 * staff projection use this vocabulary, so an `r1_public_booking` link reads
 * there as null and the OpenAPI enums stay the 0130 pair.
 */
export type AshbyScreeningIntakeType = Exclude<AshbyIntakeType, 'r1_public_booking'>;

/** True for exactly the three values of the 0144 intake CHECK. */
export function isAshbyIntakeType(value: unknown): value is AshbyIntakeType {
  return typeof value === 'string' && (ASHBY_INTAKE_TYPES as readonly string[]).includes(value);
}

/**
 * 0144 §3: the closed message (SQLSTATE P0001) the phone-engagement guard
 * raises when a phone RPC (`ensure_ashby_phone_engagement`, reached through
 * `request_candidate_phone_call` and `schedule_candidate_phone_appointment`)
 * would give an `r1_public_booking` link an engagement. The whole transaction
 * rolls back, so nothing was written.
 */
export const R1_PUBLIC_BOOKING_ENGAGEMENT_REFUSAL =
  'r1_public_booking: a public booking import never gets a phone engagement';

/**
 * True for exactly that refusal as PostgREST relays it (`code` P0001 and the
 * closed message), so a route can answer it as a plain refusal instead of an
 * outage (S12 fix round F4). Any other database error is false.
 */
export function isR1PublicBookingEngagementRefusal(error: unknown): boolean {
  if (error === null || typeof error !== 'object') return false;
  const { code, message } = error as { code?: unknown; message?: unknown };
  return code === 'P0001' && message === R1_PUBLIC_BOOKING_ENGAGEMENT_REFUSAL;
}

/** 0130 §1: the closed `profile_outcome` vocabulary on the link (a CHECK). */
export type AshbyProfileOutcome =
  | 'applied'
  | 'number_invalid'
  | 'number_placeholder'
  | 'number_shared'
  | 'name_missing'
  | 'resume_found'
  | 'resume_shape_unknown'
  | 'stage_moved'
  | 'application_inactive'
  | 'mapping_inactive'
  | 'subject_request_hold'
  | 'engagement_active'
  | 'not_applicable'
  | 'ashby_unavailable'
  | 'identity_unconfirmed'
  | 'application_terminal'
  | 'candidate_missing';

/** 0130 §5: why the caller sends no number. The RPC refuses any other value. */
export type AshbyProfileSkipReason = 'number_invalid' | 'number_placeholder' | 'name_missing';

/**
 * One application of the Ashby candidate profile (0130 §5). Carries contact
 * data, so it goes to the RPC and nowhere else: never into a log, an error, a
 * job payload or an audit row.
 */
export interface AshbyCandidateProfileInput {
  applicationLinkId: string;
  /** The 0130 §5 RPC accepts only the two screening intakes. */
  intake: AshbyScreeningIntakeType;
  /** Sanitised name. Sent for `phone_parsing` only. */
  name?: string | null;
  /** Bounded email. Sent for `phone_parsing` only. */
  email?: string | null;
  /** The Ashby number as written, or null. */
  phoneRaw: string | null;
  /** The derived strict +91 number: non-null only for a `dialable` verdict. */
  phoneE164: string | null;
  /** Set when no number may be applied; the number is then never sent. */
  skipReason: AshbyProfileSkipReason | null;
}

/**
 * The RPC's answer: its own status, or ensure's, plus four non-PII facts.
 * `profileOutcome` is null only for the two exits before the link is locked
 * (`invalid_request`, `application_not_found`).
 */
export interface AshbyCandidateProfileResult {
  status: string;
  engagementId?: string;
  profileOutcome: AshbyProfileOutcome | null;
  numberApplied: boolean;
  identityApplied: boolean;
  intakeStamped: boolean;
}

export interface ExistingLinkRow {
  id: string;
  externalApplicationId: string;
  terminalState?: 'withdrawn' | 'deleted' | 'manual_stage_cancel' | null;
  /**
   * The link's currently-stored opaque resume handle, if the store surfaces
   * it. Needed to decide whether a REUSED link still needs the handle
   * backfilled — see the backfill in `runImport`.
   */
  externalResumeFileHandle?: string | null;
  /**
   * 0114 (C8-F): the link's stored opaque Ashby candidate id, if the store
   * surfaces it. Decides whether a REUSED link still needs it backfilled. An
   * opaque identifier; never logged.
   */
  externalCandidateId?: string | null;
  /** 0130 + 0144: the link's intake (any of the three), if the store surfaces it. */
  intakeType?: AshbyIntakeType;
}

export interface EnqueueResult {
  status: 'inserted' | 'duplicate' | 'duplicate_marker' | 'blocked_terminal' | string;
  id?: string;
}

export interface OperationClaimRow {
  id: string;
  operationType: 'invite_delivery' | 'scorecard_write' | 'stage_move' | 'recommendation_tag';
  /**
   * The deterministic operation key. It encodes the delivery CHANNEL
   * (`ashby:invite:<app>:<channel>:<invite>`), which is why the claim RPC
   * returns it: without the key a `delivery_mode='both'` mapping enqueues two
   * operations that are indistinguishable at execution time, and both collapse
   * to the manual channel.
   */
  operationKey: string | null;
  applicationLinkId: string;
  leaseToken: string;
  attempts: number;
  maxAttempts: number;
  marker: string | null;
  /** Exact assessment session for cycle-specific scorecard operations. */
  sourceSessionId?: string | null;
  /**
   * When the operation row was created (0134). Read by the tag lane's age limit:
   * a defer refunds the attempt, so without it a deferred row never ends.
   */
  createdAt?: string | null;
  /**
   * Where the tag lane's age limit counts from (0134): `created_at`, or the
   * newest manual Retry of this operation when there is one, so a Retry after
   * the limit gets a fresh wait. Null when unknown; the lane then uses
   * `createdAt`.
   */
  ageAnchor?: string | null;
}

/** The tag lane's link read (0134): the link's Ashby ids and nothing else. */
export interface RecommendationTagLink {
  externalCandidateId: string | null;
  externalApplicationId: string | null;
}

/**
 * The candidate's authoritative verdict at run time (0134
 * `ashby_candidate_tag_verdict`): the newest assessment on any of the
 * candidate's Ashby links, not the one the operation was enqueued for.
 * `recommendation` is the RAW `assessments.recommendation` column, read for
 * the tag itself and never taken from the scorecard path. (Since M029
 * `ScorecardSource` carries the raw verdict as well and `buildScorecard`
 * refuses a missing one rather than reading it as `hold`.)
 */
export interface RecommendationTagSource {
  /**
   * `no_assessment`: no result on any of the candidate's links, so no tag.
   * `not_interested` (0168): the newest phone engagement ended with a clear no
   * to the opening interest question and no newer result exists.
   * `superseded_by_new_application` (0212, switch on only): the person waits
   * on a newer application with no result of its own, so no tag.
   */
  status: 'ok' | 'no_assessment' | 'not_interested' | 'superseded_by_new_application';
  recommendation: unknown;
  evidenceGrade: 'decision' | 'insufficient' | null;
}

/** Durable persistence for the workflow (0029/0031 tables + RPCs). */
export interface WorkflowStores {
  findLinkByApplicationId(externalApplicationId: string): Promise<ExistingLinkRow | null>;
  createLink(input: {
    externalApplicationId: string;
    externalJobId: string;
    externalStageId: string;
    jobMappingId: string | null;
    externalResumeFileHandle: string | null;
    submittedAt: string | null;
    /**
     * 0114 (C8-F): the opaque Ashby candidate id from application.info, or
     * null when the payload carries none. `ensure_ashby_phone_engagement`'s
     * same-job duplicate hold matches on it (with the job mapping). Optional
     * so an older injected store keeps compiling; never logged.
     */
    externalCandidateId?: string | null;
    /**
     * 0208, written on insert only and only when set: 'cold' for a New Lead
     * import. An ordinary Hello Christy import sends no such key at all, so
     * it also works on a database before 0208.
     */
    callLane?: 'cold';
    /** 0208: 'stage_conflict' when the import found a move between the two stages. */
    routingBlock?: 'stage_conflict';
  }): Promise<{ id: string }>;
  /** Backfill source-authentic submission evidence on a reused link. */
  bindLinkSubmittedAt?(applicationLinkId: string, submittedAt: string): Promise<void>;
  advanceIngestion(
    applicationLinkId: string,
    nextState: string,
    provenance?: { contentSha256?: string; extractorVersion?: string; structurerVersion?: string; failedReason?: string },
  ): Promise<{ status: string; state?: string }>;
  enqueueOperation(input: {
    applicationLinkId: string;
    operationType: 'invite_delivery' | 'scorecard_write' | 'stage_move' | 'recommendation_tag';
    operationKey: string;
    dependsOn?: string | null;
    marker?: string | null;
  }): Promise<EnqueueResult>;
  /**
   * Does this application link ALREADY have a `scorecard_write` operation — in
   * ANY state, under ANY historical operation key or marker?
   *
   * An Ashby scorecard cannot be retracted, so at most one may ever exist per
   * link. The `(provider, operation_key)` unique constraint enforces that only
   * for rows written under the current link-derived key; a legacy row keyed on
   * the pre-repair `ashby:scorecard:<extAppId>:<marker>` shape (whose marker
   * also changed when it stopped hashing the review path) misses BOTH unique
   * constraints, so the admission read is the only guard that catches it.
   *
   * Optional purely so existing fakes keep compiling — {@link enqueueScorecard}
   * FAILS CLOSED when it is absent rather than falling through to the generic
   * `enqueueOperation` passthrough.
   */
  findScorecardWriteOperation?(applicationLinkId: string): Promise<{ id: string } | null>;
  /**
   * Backfill the opaque resume handle onto an EXISTING link that has none.
   * Optional so every existing fake keeps compiling; when absent the backfill
   * is simply skipped. Implementations must never overwrite a non-null handle,
   * and must never bind one onto a `phone_parsing` link (ADR-0018).
   */
  bindLinkResumeHandle?(applicationLinkId: string, handle: string): Promise<void>;
  /**
   * 0114 (C8-F). Backfill the opaque Ashby candidate id onto an EXISTING link
   * that has none — a compare-and-set on `external_candidate_id IS NULL`, so a
   * stored value is never overwritten. Optional so every existing fake keeps
   * compiling; when absent the backfill is skipped.
   */
  bindLinkExternalCandidateId?(applicationLinkId: string, externalCandidateId: string): Promise<void>;
  completeOperation(id: string, leaseToken: string, externalAnchor?: string | null, marker?: string | null): Promise<'ok' | 'not_owned'>;
  failOperation(id: string, leaseToken: string, errorCode: string, retryable: boolean): Promise<{ outcome: 'retry' | 'failed' } | 'not_owned'>;
}

/**
 * The runtime's persistence surface: {@link WorkflowStores} plus the seams a
 * live worker needs. Kept as a SEPARATE interface so the pure orchestrators —
 * and every existing fake that implements `WorkflowStores` — are unchanged; a
 * decision function has no business claiming a lease or parking a lifecycle.
 */
/** Request 2A: the thin-call backfill's options for `enqueueScorecardWrite`. */
export interface ScorecardEnqueueOptions {
  /** Run every check (also the RPC's session check), then answer `would_enqueue` instead of enqueuing. */
  readonly dryRun?: boolean;
  /** Also admit a PAUSED mapping that is not archived and is a screening mapping. */
  readonly allowPausedMapping?: boolean;
}

export interface RuntimeWorkflowStores extends WorkflowStores {
  /**
   * Leased claim of the next runnable operation of `operationType`. Returns
   * null when the queue is empty. The 0032 RPC never returns an operation
   * whose application link is terminal, and honours the scorecard-before-stage
   * dependency gate.
   *
   * This closes the single most load-bearing dead seam in the merged code:
   * `claim_ashby_operation` shipped in 0031 with no TypeScript caller, so
   * `OperationClaimRow` had no producer and `completeOperation`'s required
   * `leaseToken` was unobtainable.
   */
  claimOperation(
    operationType: 'invite_delivery' | 'scorecard_write' | 'stage_move' | 'recommendation_tag',
    owner: string,
    leaseSeconds: number,
  ): Promise<OperationClaimRow | null>;
  /**
   * Read the durable ingestion state for a link (null when absent).
   * `failedReason` is the sanitized code a `failed_review` row rests on (the
   * B3 fallback reads it); optional so older injected stores still type.
   */
  readIngestion(
    applicationLinkId: string,
  ): Promise<{ state: string; attempts: number; failedReason?: string | null } | null>;
  /** Read the link row needed to materialize an invite (opaque ids only). */
  readLink(applicationLinkId: string): Promise<WorkflowLinkRow | null>;
  /** Read only bounded assessment fields needed for the approved scorecard sink. */
  readScorecardSource?(
    applicationLinkId: string,
    sourceSessionId?: string | null,
  ): Promise<import('./scorecard.js').ScorecardSource | null>;
  /**
   * DEFER a running operation back to pending because a prerequisite stopped
   * holding after the claim. Refunds the attempt the claim charged and
   * reschedules behind a bounded delay.
   *
   * This is NOT `failOperation(..., retryable)`: that leaves the attempt spent
   * and reschedules with no backoff, which is how a five-attempt budget was
   * consumed in ~20 seconds by an invite waiting on an ingestion that was
   * working correctly. A wait is not a failure.
   */
  deferOperation(
    id: string,
    leaseToken: string,
    reasonCode: string,
    delaySeconds: number,
  ): Promise<'ok' | 'not_owned'>;
  /**
   * Return an ingestion from `extracting` to `queued` because the PARSER was
   * unavailable (timed out on a contended CPU, or the bounded pool refused the
   * submission) — never because of anything learned about the document.
   *
   * A SEPARATE seam from `advanceIngestion` on purpose. `extracting -> queued`
   * is deliberately not a legal transition for the generic path: by the time a
   * row is `extracting` the bytes have been downloaded, so a requeue is a
   * re-download, and the ONLY justification for paying that again is that no
   * statement about the file was ever produced. Migration 0039 makes the edge
   * legal solely through this guarded, reason-allowlisted, attempt-charging
   * RPC, and keeps `advance_ashby_ingestion` refusing it.
   *
   * The 0032 five-attempt ceiling is NOT relaxed: this charges an attempt like
   * every other requeue and answers `retry_exhausted` at the bound.
   *
   * Optional so existing fakes compile; the worker fails LOUDLY (a durable
   * `failed_review`) when it is absent rather than waiting on a seam that
   * cannot record the wait.
   */
  deferIngestionParse?(
    applicationLinkId: string,
    reasonCode: string,
  ): Promise<{ status: string; attempts?: number }>;
  /**
   * Return an ingestion stranded in `scanning` or `extracting` to `queued`
   * because the PROCESS THAT OWNED IT DIED — a deploy, a restart, an OOM —
   * never because of anything learned about the document.
   *
   * A SEPARATE seam from `advanceIngestion` for the same reason
   * `deferIngestionParse` is one: `extracting -> queued` is refused on the
   * generic path (`parse_defer_only`), so a redelivered webhook cannot walk a
   * live ingestion backwards mid-download.
   *
   * `structuring` is deliberately NOT recoverable. It is POST-PERSIST, and
   * `updateCandidateFromParse` is CAS-guarded on `.is('resume_id', null)`, so
   * re-driving a row whose persist already bound the candidate discards the
   * second parse and strands it outside `recover_ashby_model_degraded` for
   * ever — the 0084 trap. The health surface counts it instead.
   *
   * `queued` and `fetching` are NOT recoverable here either — they already
   * self-heal (`queued -> fetching` is legal, `fetching -> fetching` is an
   * idempotent no-op), and accepting them would let one worker yank a healthy
   * in-flight row out from under another.
   *
   * LIVENESS IS THE RPC'S DECISION. A queue lease is not a process: the runner
   * keeps running a handler whose heartbeat failed, and `reclaim_expired_jobs`
   * requeues with no liveness proof. The RPC answers `recently_active` for a
   * row touched inside its staleness window, and the caller must treat that as
   * a WAIT, never a failure.
   *
   * The 0032 five-attempt ceiling is NOT relaxed: this charges an attempt like
   * every other requeue and answers `retry_exhausted` at the bound.
   *
   * Optional so existing fakes compile; the worker fails LOUDLY (a durable
   * `failed_review`) when it is absent rather than silently completing a job
   * whose row can never advance — which is the exact defect 0097 exists to fix.
   */
  resumeIngestionMidflight?(
    applicationLinkId: string,
    reasonCode: string,
  ): Promise<{ status: string; attempts?: number; fromState?: string }>;
  /** Park a completed application as `writeback_pending` (audited, idempotent). */
  markWritebackPending(applicationLinkId: string, reason: string): Promise<{ status: string }>;
  /** Materialize/adopt the phone-primary engagement after resume readiness. */
  ensurePhoneEngagement?(applicationLinkId: string): Promise<{
    status: string;
    /** `0057` returns this on every branch that has an engagement. */
    engagementId?: string;
  }>;
  /**
   * Push a non-terminal engagement's `next_eligible_at` LATER, so per-candidate
   * question generation can finish before the call plan is snapshotted.
   * Optional: older injected stores omit it and the dial is simply not held.
   */
  deferPhoneDialForQuestions?(
    engagementId: string,
    graceSeconds: number,
  ): Promise<{ status: string }>;
  /**
   * 0130 §5 (ADR-0018). Apply the Ashby candidate profile to one link and run
   * ensure in the same transaction. Every eligibility decision — terminal
   * link, mapping, DSAR hold, engagement state, intake stamp, the strict,
   * once-only, never-shared number — is the RPC's. Optional so existing fakes
   * compile.
   */
  applyAshbyCandidateProfile?(input: AshbyCandidateProfileInput): Promise<AshbyCandidateProfileResult>;
  /** 0130: record a profile outcome the job decided before reaching the RPC. */
  recordAshbyProfileOutcome?(applicationLinkId: string, outcome: AshbyProfileOutcome): Promise<void>;
  /**
   * 0130 §6. Claim the links due for the profile job (SKIP LOCKED, counted
   * and backed off in SQL), returning their ids only.
   */
  claimAshbyProfileDue?(input: { limit: number }): Promise<string[]>;
  /**
   * Enqueue the verified scorecard sink after a durable assessment insert.
   * `opts` serves the admin thin-call backfill only (request 2A): `dryRun`
   * answers `would_enqueue` after every check (or the real run's refusal,
   * such as `session_mismatch`) and writes nothing;
   * `allowPausedMapping` also admits a paused, unarchived screening mapping.
   */
  enqueueScorecardWrite?(
    applicationLinkId: string,
    sessionId: string,
    opts?: ScorecardEnqueueOptions,
  ): Promise<{ status: string }>;
  /**
   * Enqueue the Christy verdict tag for the session's newest assessment (0134).
   * Answers `disabled` without a call while ASHBY_RECOMMENDATION_TAGS_ENABLED is
   * off. Optional so existing fakes compile.
   */
  enqueueRecommendationTag?(applicationLinkId: string, sessionId: string): Promise<{ status: string }>;
  /**
   * 0212: enqueue ONE `recommendation_tag` operation for an application that now
   * supersedes the person's old result (key `<link>:new_application`). Answers
   * `disabled` while ASHBY_RECOMMENDATION_TAGS_ENABLED is off and `switch_off`
   * while ASHBY_TAG_CLEAR_ON_NEW_APPLICATION is off, both without a call.
   * `opts` serves the admin backfill only: `dryRun` writes nothing (answers
   * `would_enqueue` or the refusal), `allowPausedMapping` also admits a paused,
   * unarchived screening mapping. Optional so existing fakes compile.
   */
  enqueueNewApplicationTag?(
    applicationLinkId: string,
    opts?: ScorecardEnqueueOptions,
  ): Promise<{ status: string }>;
  /**
   * The tag lane's link read: the link's Ashby candidate and application ids,
   * or null when the link cannot be read. Optional so existing fakes compile.
   */
  readRecommendationTagLink?(applicationLinkId: string): Promise<RecommendationTagLink | null>;
  /**
   * The candidate's authoritative verdict, decided now across every link of
   * the candidate (0134 `ashby_candidate_tag_verdict`), or null when it cannot
   * be read. `externalCandidateId` is the link's stored Ashby candidate id, or
   * the one the lane resolved from `application.info`. Optional so existing
   * fakes compile.
   */
  readRecommendationTagSource?(
    applicationLinkId: string,
    externalCandidateId: string | null,
  ): Promise<RecommendationTagSource | null>;
  /**
   * CAS a manual invite_delivery operation from `running` to
   * `awaiting_manual_delivery`. The invite digest exists but no recruiter has
   * obtained a usable link, so this is deliberately NOT success.
   */
  parkOperationAwaitingDelivery(
    id: string,
    leaseToken: string,
    externalAnchor: string | null,
  ): Promise<'ok' | 'not_owned'>;
}

/** The link fields the runtime needs; deliberately no PII and no tokens. */
export interface WorkflowLinkRow {
  id: string;
  externalApplicationId: string;
  externalJobId: string | null;
  /**
   * Opaque resume file handle, or null when the application carried none.
   *
   * This — not "does an ingestion row exist" — is the authoritative answer to
   * "is this application resume-backed?". `runImport` seeds an ingestion row
   * for EVERY link, so the row-existence test was always true and a no-resume
   * application would have waited forever for an ingestion with nothing to do.
   */
  externalResumeFileHandle: string | null;
  jobMappingId: string | null;
  candidateId: string | null;
  sessionId: string | null;
  inviteId: string | null;
  lifecycle: string;
  terminalState: 'withdrawn' | 'deleted' | 'manual_stage_cancel' | null;
  /** 0130 + 0144: the link's intake (any of the three), if the store surfaces it. */
  intakeType?: AshbyIntakeType;
}

/** Mapping activity + tenant config resolved for a job. */
export interface ResolvedMapping extends MappingActivity {
  id: string | null;
  deliveryMode: DeliveryMode;
  /** Defaults to browser_primary for legacy/injected mappings. */
  screeningMode?: 'browser_primary' | 'phone_primary';
  externalResumeFileHandleFromApp?: string | null;
}

export interface OrchestrationGates {
  /** Master integration switch. When false, orchestrators no-op with 'disabled'. */
  enabled: boolean;
  /** Email provider gate. */
  email: EmailProviderState;
}

// ── 1. Import orchestrator ───────────────────────────────────────────────────

/** How the PII-minimal candidate shell was disposed of by one import. */
export type ImportShellStatus =
  | 'created'
  | 'reused'
  /** Deliberately not attempted (terminal application, or no mapping to own it). */
  | 'skipped'
  /** No shell seam was injected at all — a decision-only caller. */
  | 'unavailable';

export type ImportResult =
  | {
      status: 'imported';
      applicationLinkId: string;
      reused: boolean;
      decision: ImportDecision;
      /** The bound candidate shell, or null when none was created. */
      candidateId?: string | null;
      shell?: ImportShellStatus;
      /**
       * PR-L: present (true) ONLY when an invite_delivery operation that would
       * have been enqueued was skipped because the legacy browser lane is
       * retired. Absent in every other case, so the pre-retirement result shape
       * is unchanged.
       */
      legacyInviteSkipped?: true;
      /**
       * 0208: present (true) when this import found a move between New Lead
       * and Hello Christy and the link is (now) blocked. The caller asks the
       * database to close its cycle as cancelled / stage_conflict at once, so
       * the list shows "Not called" instead of "In process".
       */
      routingBlocked?: true;
    }
  /**
   * The link and ingestion row are durable but the candidate shell could NOT
   * be bound.
   *
   * This is a distinct outcome and not a variant of `imported` because the
   * caller must be able to tell "finished" from "finished except for the one
   * row that makes this application visible". Every step of `runImport` is
   * idempotent, so the correct response is to RETRY the whole import.
   */
  | { status: 'shell_unbound'; applicationLinkId: string; reason: string }
  | { status: 'skipped'; reason: string }
  | { status: 'disabled' };

export interface ImportDeps {
  gates: OrchestrationGates;
  client: ApplicationReader;
  stores: WorkflowStores;
  /** Resolve mapping activity + config for the re-read job id. */
  resolveMapping(jobId: string): Promise<ResolvedMapping>;
  /** Authoritative intake fence, called before link/ingestion/materialization. */
  admitIntake?: (input: { applicationId: string; jobId: string; stageId: string }) => Promise<boolean>;
  /** Read the app's resume file handle from the authoritative info (opaque). */
  readResumeFileHandle?(info: unknown): string | null;
  /**
   * Bind the PII-minimal `queued` candidate shell for a freshly imported link.
   *
   * Injected rather than called directly so this orchestrator keeps no
   * knowledge of ownership resolution — the composition root already resolves
   * the mapping for a link, and duplicating that here would fork it.
   *
   * Optional so decision-only callers (and every pre-existing test fake) still
   * compile. When it is absent the import reports `shell: 'unavailable'` and
   * `candidateId: null` — an explicit, assertable fact, NOT a silent success.
   * The queue handler that owns the durable import job is what refuses to
   * complete on it.
   */
  materializeShell?(applicationLinkId: string): Promise<
    { status: 'created' | 'reused'; candidateId: string }
    | { status: 'skipped'; reason: string }
    | { status: 'failed'; reason: string }
  >;
  /**
   * PR-L: reports whether the legacy browser screening lane is still enabled.
   * When it returns false, `runImport` enqueues NO invite_delivery operation for
   * a browser-primary (non phone_primary) mapping, because the invite it would
   * mint points at a lane that now answers 410. The phone_primary path never
   * enqueued invites here and is untouched.
   *
   * Optional and read as "enabled" when absent, so every pre-existing caller and
   * test fake behaves exactly as before.
   */
  legacyBrowserScreeningEnabled?: () => boolean;
  /**
   * 0208 routing (routing-lanes.ts). Absent = today's import exactly. Present,
   * it may only ADD: a New Lead application of a job with an open cold lane is
   * imported as a cold link, and a move between New Lead and Hello Christy
   * after go-live marks the link blocked ("Not called"). Every seam answers
   * null when the database has no routing (before 0208), which is again
   * today's import.
   */
  routing?: ImportRouting;
}

/** The import's routing seams (0208). */
export interface ImportRouting {
  /** The job's cold lane, or null. Never throws. */
  coldLane(jobId: string): Promise<ColdLane | null>;
  /** New Lead stage ids + go-live, or null (no conflict check, no lane check on reuse). */
  control(): Promise<RoutingControl | null>;
  /** The cold lane's history fence (null fence = test pass). Throws on a provider failure. */
  admitCold(input: { applicationId: string; stageId: string; fenceAt: string | null }): Promise<'admit' | 'not_after_activation'>;
  /** The conflict rule on Ashby history. Throws on a provider failure (the job retries). */
  detectConflict(input: {
    applicationId: string;
    helloChristyStageId: string;
    newLeadStageIds: readonly string[];
    goLiveAt: string;
  }): Promise<boolean>;
  /** The routing columns of an existing link, or null when unreadable. */
  readLinkRouting(applicationLinkId: string): Promise<LinkRouting | null>;
  /** `block_ashby_link_routing(link, 'stage_conflict')`. Throws on an RPC error. */
  blockLink(applicationLinkId: string): Promise<string>;
}

/**
 * Import one application by its opaque id. Re-reads the authoritative
 * application.info, applies {@link decideImport}, then (on eligibility) resolves
 * the application-id-only identity, creates/reuses exactly one link, seeds the
 * ingestion row, and enqueues the per-delivery-mode invite operation(s).
 */
export async function runImport(externalApplicationId: string, deps: ImportDeps): Promise<ImportResult> {
  if (!deps.gates.enabled) return { status: 'disabled' };

  const info = await deps.client.applicationInfo(externalApplicationId);
  const view: ApplicationView = extractApplicationInfo(info.results);
  const appId = view.applicationId ?? externalApplicationId;

  const existing = await deps.stores.findLinkByApplicationId(appId);
  if (existing?.terminalState) return { status: 'skipped', reason: 'terminal' };
  // 0144: the M035 public booking import owns this application. No stage
  // webhook, reconciliation or backlog run may seed an ingestion, bind a
  // resume, materialize a shell or enqueue an operation for it, so this
  // returns before every read and write below (the mapping, the intake
  // admission, candidate.info, the binds, the link, the ingestion row).
  if (existing?.intakeType === 'r1_public_booking') return { status: 'skipped', reason: 'r1_public_booking' };

  const jobId = view.jobId;
  if (!jobId) return { status: 'skipped', reason: 'no_job' };
  const mapping = await deps.resolveMapping(jobId);

  let decision = decideImport(view, mapping, existing?.terminalState ?? null);
  // ── 0208: the cold lane, only where today's answer is `stage_not_ai` ──────
  let coldLane: { lane: ColdLane; viaTest: boolean } | null = null;
  if (decision.action !== 'import' && decision.reason === 'stage_not_ai' && deps.routing && view.applicationId && view.currentStageId) {
    const lane = await deps.routing.coldLane(jobId);
    const match = matchColdLane(lane, view.currentStageId, view.candidateId);
    if (lane && match && lane.mappingId === mapping.id) {
      coldLane = { lane, viaTest: match.viaTest };
      decision = { action: 'import', applicationId: view.applicationId, jobId, stageId: view.currentStageId };
    }
  }
  if (decision.action !== 'import') return { status: 'skipped', reason: decision.reason };
  if (coldLane) {
    // The cold lane's own fence: newly added to New Lead since cold went on
    // (no fence for a test pass). A provider failure throws: the job retries.
    const fenceAt = coldLane.viaTest ? null : coldLane.lane.fenceAt;
    if (!coldLane.viaTest && !fenceAt) return { status: 'skipped', reason: 'mapping_inactive' };
    const verdict = await deps.routing!.admitCold({ applicationId: decision.applicationId, stageId: decision.stageId, fenceAt });
    if (verdict !== 'admit') return { status: 'skipped', reason: 'mapping_inactive' };
  } else if (deps.admitIntake && !(await deps.admitIntake({
    applicationId: decision.applicationId, jobId: decision.jobId, stageId: decision.stageId,
  }))) return { status: 'skipped', reason: 'mapping_inactive' };

  // ── 0208: a move between New Lead and Hello Christy after go-live ─────────
  // Read only when the database has routing and go-live has happened, so
  // before that this is no read and no write at all.
  let stageConflict = false;
  let control: RoutingControl | null = null;
  if (deps.routing) {
    control = await deps.routing.control();
    if (control?.goLiveAt && control.newLeadStageIds.length > 0 && mapping.aiScreeningStageId) {
      stageConflict = await deps.routing.detectConflict({
        applicationId: decision.applicationId,
        helloChristyStageId: mapping.aiScreeningStageId,
        newLeadStageIds: control.newLeadStageIds,
        goLiveAt: control.goLiveAt,
      });
    }
  }
  if (existing && existing.externalApplicationId === appId && deps.routing && control) {
    const current = await deps.routing.readLinkRouting(existing.id);
    if (stageConflict) {
      // Every link, old ones too (M7). Idempotent in SQL; never cuts a call.
      if (!current?.routingBlock) await deps.routing.blockLink(existing.id);
    } else if (current && !current.routingBlock && (current.callLane === 'cold') !== (coldLane !== null)) {
      // The application sits in the other lane's stage with no conflict (only
      // possible before go-live, under a test pass): the link keeps its lane
      // and nothing is re-imported for it.
      return { status: 'skipped', reason: 'lane_mismatch' };
    }
  }

  // Application-id-only identity: reuse the existing non-terminal link or create one.
  // Ashby does not consistently include candidate-level attachments in
  // application.info. Fall back to candidate.info only when the application
  // payload has no usable handle; immediately discard everything except the
  // bounded opaque handle extracted by the injected reader.
  let resumeHandle = deps.readResumeFileHandle?.(info.results) ?? null;
  if (!resumeHandle && view.candidateId && deps.client.candidateInfo && deps.readResumeFileHandle) {
    const candidate = await deps.client.candidateInfo(view.candidateId);
    resumeHandle = deps.readResumeFileHandle(candidate.results);
  }
  let linkId: string;
  let reused: boolean;
  if (existing && existing.externalApplicationId === appId) {
    linkId = existing.id;
    reused = true;
    // Backfill-on-reuse. The handle used to be captured ONLY in the create
    // branch, so a link first imported before the application carried a resume
    // (or before the handle was readable) never acquired one on any later
    // re-import: `external_resume_file_handle` stayed null forever, ingestion
    // had nothing to resolve, and the invite went out down the no-resume path
    // with no resume ever ingested. Never overwrites an existing handle.
    //
    // 0130 (ADR-0018): never onto a `phone_parsing` link either. The Ashby
    // profile was applied, so the application stays phone parsing (owner
    // decision Q1) and nothing re-parses over it. The store's intake filter
    // enforces the same rule; this line makes the refusal visible.
    if (resumeHandle && existing.intakeType === 'phone_parsing') {
      logger.info('unknown_event', {
        error_category: 'ashby_late_resume_ignored',
        error_type: 'phone_parsing',
      });
    } else if (resumeHandle && !existing.externalResumeFileHandle && deps.stores.bindLinkResumeHandle) {
      await deps.stores.bindLinkResumeHandle(linkId, resumeHandle);
    }
    if (view.submittedAt && deps.stores.bindLinkSubmittedAt) {
      await deps.stores.bindLinkSubmittedAt(linkId, view.submittedAt);
    }
    // 0114 (C8-F): the same backfill-on-reuse for the opaque Ashby candidate
    // id. Before 0114 nothing wrote `external_candidate_id`, so every link
    // imported earlier has none and the duplicate hold's
    // (external_candidate_id, job mapping) match could never fire for it. The
    // store's CAS (`external_candidate_id IS NULL`) never overwrites a value.
    if (view.candidateId && !existing.externalCandidateId && deps.stores.bindLinkExternalCandidateId) {
      await deps.stores.bindLinkExternalCandidateId(linkId, view.candidateId);
    }
  } else {
    const created = await deps.stores.createLink({
      externalApplicationId: appId,
      externalJobId: jobId,
      externalStageId: decision.stageId,
      jobMappingId: mapping.id,
      externalResumeFileHandle: resumeHandle,
      submittedAt: view.submittedAt ?? null,
      // 0114 (C8-F): opaque, bounded by the extractor's safeId; never logged.
      externalCandidateId: view.candidateId ?? null,
      // 0208: only when set, so a Hello Christy import sends neither key.
      ...(coldLane ? { callLane: 'cold' as const } : {}),
      ...(stageConflict ? { routingBlock: 'stage_conflict' as const } : {}),
    });
    linkId = created.id;
    reused = false;
  }

  // Seed the ingestion row (idempotent) and enqueue invite delivery per mode.
  await deps.stores.advanceIngestion(linkId, 'queued');

  // ── Candidate shell, BEFORE the invite operations ────────────────────────
  // Ordered here for one reason: a failure below must leave the least work
  // done. The link and the ingestion row are the higher-value records and are
  // already durable; the invite operations are cheap to enqueue and the shell
  // is the row that makes this application visible at all. A shell failure
  // therefore returns before the operations exist, and the retry re-runs a
  // fully idempotent sequence.
  //
  // NOTE the failure is NOT swallowed. A logged-and-ignored shell failure is
  // exactly the invisible-candidate defect this seam exists to close.
  let candidateId: string | null = null;
  let shell: ImportShellStatus = 'unavailable';
  if (deps.materializeShell) {
    const bound = await deps.materializeShell(linkId);
    if (bound.status === 'failed') {
      return { status: 'shell_unbound', applicationLinkId: linkId, reason: bound.reason };
    }
    shell = bound.status;
    candidateId = bound.status === 'skipped' ? null : bound.candidateId;
  }

  // In phone-primary mode the browser path remains available to recruiters,
  // but no invite is automatically delivered merely because the application
  // entered the stage. The post-parse engagement is the primary path.
  const channels = channelsForMode(mapping.deliveryMode);
  // PR-L: with the legacy lane retired the application is still imported,
  // linked and ingested; only the browser invite is withheld.
  const browserInvites = mapping.screeningMode !== 'phone_primary';
  const legacyLaneRetired = deps.legacyBrowserScreeningEnabled?.() === false;
  if (browserInvites && !legacyLaneRetired && channels.email) {
    await deps.stores.enqueueOperation({
      applicationLinkId: linkId,
      operationType: 'invite_delivery',
      operationKey: inviteDeliveryOperationKey({ externalApplicationId: appId, channel: 'email', inviteId: 'pending' }),
    });
  }
  if (browserInvites && !legacyLaneRetired && channels.manual) {
    await deps.stores.enqueueOperation({
      applicationLinkId: linkId,
      operationType: 'invite_delivery',
      operationKey: inviteDeliveryOperationKey({ externalApplicationId: appId, channel: 'manual', inviteId: 'pending' }),
    });
  }

  const legacyInviteSkipped = browserInvites && legacyLaneRetired
    && (channels.email || channels.manual);
  return {
    status: 'imported', applicationLinkId: linkId, reused, decision, candidateId, shell,
    ...(legacyInviteSkipped ? { legacyInviteSkipped: true as const } : {}),
    ...(stageConflict ? { routingBlocked: true as const } : {}),
  };
}

// ── 2. Ingestion job orchestrator ────────────────────────────────────────────

export type IngestionJobResult =
  | { status: 'done'; outcome: IngestionOutcome }
  | { status: 'disabled' }
  | { status: 'no_resume' };

export interface IngestionJobDeps {
  gates: OrchestrationGates;
  stores: WorkflowStores;
  /** Build the ephemeral ingestion ports (fetch/scan/guard/parse/fallback). */
  buildIngestionPorts(input: {
    applicationLinkId: string;
    onState: IngestionPorts['onState'];
  }): IngestionPorts | null;
  /** Poll: has the application become terminal since the job started? */
  isCancelled(applicationLinkId: string): Promise<boolean>;
}

/**
 * Run the ephemeral ingestion for one link, wiring each state emission through
 * the durable `advanceIngestion` store so restarts resume from the last state.
 */
export async function runIngestionJob(applicationLinkId: string, deps: IngestionJobDeps): Promise<IngestionJobResult> {
  if (!deps.gates.enabled) return { status: 'disabled' };
  const ports = deps.buildIngestionPorts({
    applicationLinkId,
    onState: async (state, provenance) => {
      await deps.stores.advanceIngestion(applicationLinkId, state, provenance);
    },
  });
  if (!ports) return { status: 'no_resume' };
  const outcome = await runResumeIngestion(ports, () => deps.isCancelled(applicationLinkId));
  return { status: 'done', outcome };
}

// ── 3. Invite delivery orchestrator ──────────────────────────────────────────

export type InviteDeliveryResult =
  | { status: 'issued' | 'reused'; channel: 'email' | 'manual'; delivery: 'sent' | 'blocked_provider' | 'manual_reissue' }
  | { status: 'blocked_terminal' }
  | { status: 'disabled' };

export interface InviteDeliveryDeps {
  gates: OrchestrationGates;
  /** Existing active invite for the application (if any). */
  existingActiveInvite: ActiveInviteView | null;
  applicationTerminal: boolean;
  externalApplicationId: string;
  /** Site-relative recruiter reissue path for the manual channel. */
  recruiterReissuePath: string;
}

/** Decide+shape one channel's invite delivery (no real send; gated). */
export function runInviteDelivery(channel: 'email' | 'manual', deps: InviteDeliveryDeps): InviteDeliveryResult {
  if (!deps.gates.enabled) return { status: 'disabled' };
  const decision = decideInviteIssue(deps.existingActiveInvite, deps.applicationTerminal);
  if (decision.action === 'blocked_terminal') return { status: 'blocked_terminal' };
  const status = decision.action === 'reuse_active' ? 'reused' : 'issued';

  if (channel === 'email') {
    const send = decideEmailSend(deps.gates.email);
    return { status, channel, delivery: send.action === 'send' ? 'sent' : 'blocked_provider' };
  }
  // Manual channel: token-free recruiter reissue indirection only.
  const manual = buildManualDelivery({
    externalApplicationId: deps.externalApplicationId,
    recruiterReissuePath: deps.recruiterReissuePath,
  });
  // A malformed path is surfaced as blocked; never a fabricated send.
  return { status, channel, delivery: manual.ok ? 'manual_reissue' : 'blocked_provider' };
}

// ── 4. Scorecard → stage saga ────────────────────────────────────────────────

export type SagaResult =
  | { status: 'scorecard_enqueued' | 'scorecard_duplicate'; marker: string }
  | { status: 'stage_enqueued' }
  | { status: 'stage_skipped'; reason: 'not_ai_stage' | 'human_moved' | 'scorecard_unconfirmed' }
  | { status: 'blocked_scorecard'; reason: string }
  | { status: 'disabled' };

export interface SagaDeps {
  gates: OrchestrationGates;
  stores: WorkflowStores;
  client: ApplicationReader;
  scale: ScorecardScale;
  applicationLinkId: string;
  externalApplicationId: string;
  /** The mapping's current AI screening stage id (for the re-read guard). */
  aiScreeningStageId: string;
  /** The scorecard_write operation id (if already enqueued) for the dependency. */
}

/**
 * Phase 1 of the saga: build the redaction-safe scorecard and enqueue the
 * scorecard_write op. The key is derived from the APPLICATION LINK alone, so
 * `uq_ashby_operations_key` enforces at most one scorecard per link no matter
 * how the content marker changes — including when the marker moves because the
 * assessment's normalized red flags changed. An Ashby scorecard cannot be
 * retracted, so a changed marker must never read as "new work". A duplicate key
 * or marker short-circuits (already written).
 *
 * The unique key only covers rows written under the CURRENT key shape, so a
 * link-scoped admission read through {@link WorkflowStores.findScorecardWriteOperation}
 * runs first and also catches legacy rows (old `ashby:scorecard:<extAppId>:<marker>`
 * key, pre-repair review-path marker). Missing or failing seam ⇒ blocked, never
 * a fall-through to the generic enqueue.
 */
export async function enqueueScorecard(source: ScorecardSource, deps: SagaDeps): Promise<SagaResult> {
  if (!deps.gates.enabled) return { status: 'disabled' };
  // C3 (0114 §4): while ASHBY_THIN_SCORECARDS_ENABLED is off, an
  // INSUFFICIENT-evidence interview is held for a human and never enqueued —
  // the same gate `enqueueScorecardWrite` applies, checked before any store
  // call. With it on (request 2A) it is enqueued, but only when its Summary
  // opens with the thin line (M1): the caller builds the source.
  const thin = source.evidenceGrade === 'insufficient';
  if (thin && !thinScorecardsEnabled()) {
    return { status: 'blocked_scorecard', reason: 'evidence_insufficient' };
  }
  const built = buildScorecard(source, deps.scale);
  if (!built.ok) return { status: 'blocked_scorecard', reason: built.reason };
  if (thin && !hasThinCallLine(built.scorecard.summary)) {
    return { status: 'blocked_scorecard', reason: THIN_MARK_MISSING };
  }
  // LINK-SCOPED admission, ahead of the enqueue and independent of any key or
  // marker shape — the same guard the authoritative `enqueueScorecardWrite`
  // seam applies, reached through the store rather than re-implemented here.
  if (!deps.stores.findScorecardWriteOperation) {
    // No admission seam ⇒ no way to see a legacy row ⇒ refuse to enqueue.
    return { status: 'blocked_scorecard', reason: 'scorecard_admission_unavailable' };
  }
  let existing: { id: string } | null;
  try {
    existing = await deps.stores.findScorecardWriteOperation(deps.applicationLinkId);
  } catch {
    // Fail closed: a lookup we could not complete must never be read as
    // "no scorecard yet" and produce a second, unretractable provider write.
    return { status: 'blocked_scorecard', reason: 'scorecard_admission_error' };
  }
  if (existing) return { status: 'scorecard_duplicate', marker: built.marker };
  const res = await deps.stores.enqueueOperation({
    applicationLinkId: deps.applicationLinkId,
    operationType: 'scorecard_write',
    operationKey: `ashby:scorecard:link:${deps.applicationLinkId}`,
    marker: built.marker,
  });
  if (res.status === 'inserted') return { status: 'scorecard_enqueued', marker: built.marker };
  if (res.status === 'duplicate' || res.status === 'duplicate_marker') {
    return { status: 'scorecard_duplicate', marker: built.marker };
  }
  return { status: 'blocked_scorecard', reason: res.status };
}

/**
 * Phase 2 of the saga: enqueue the stage_move ONLY after re-reading the
 * authoritative application and confirming it is STILL at the mapped AI stage
 * (a human move away → skip, never undo). The stage op depends on the scorecard
 * op so it cannot run before the scorecard succeeds.
 */
export async function enqueueStageMove(
  scorecardOperationId: string,
  deps: SagaDeps,
): Promise<SagaResult> {
  if (!deps.gates.enabled) return { status: 'disabled' };
  const info = await deps.client.applicationInfo(deps.externalApplicationId);
  const view = extractApplicationInfo(info.results);
  if (!view.currentStageId || view.currentStageId !== deps.aiScreeningStageId) {
    // A human/TA moved the application away from the AI stage — never undo it.
    return { status: 'stage_skipped', reason: 'human_moved' };
  }
  const res = await deps.stores.enqueueOperation({
    applicationLinkId: deps.applicationLinkId,
    operationType: 'stage_move',
    operationKey: `ashby:stage:${deps.externalApplicationId}:${deps.aiScreeningStageId}`,
    dependsOn: scorecardOperationId,
  });
  if (res.status === 'inserted' || res.status === 'duplicate') return { status: 'stage_enqueued' };
  return { status: 'stage_skipped', reason: 'scorecard_unconfirmed' };
}
