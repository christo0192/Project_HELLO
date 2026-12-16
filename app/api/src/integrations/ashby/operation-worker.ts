/**
 * ashby/operation-worker.ts — leased executor for the `ashby_operations` outbox.
 *
 * ══ WHAT RUNS (read before changing SUPPORTED_OPERATION_TYPES) ══
 *
 * Three lanes run, each selected explicitly: `invite_delivery`, `scorecard_write`
 * (the tenant-verified form binding, HELLO_CHRISTY_SCORECARD_BINDING) and
 * `recommendation_tag` (the Christy verdict tag, see recommendation-tags.ts).
 *
 * `stage_move` is never claimed and never executed:
 *
 *   1. `AshbyClient.applicationChangeStage` has no production caller, and this
 *      worker adds none.
 *   2. The 0029 `trg_ashby_operation_dependency` trigger raises P0001 if a
 *      `stage_move` tries to reach running/succeeded before its `scorecard_write`
 *      dependency has succeeded — a DB-level backstop, not application logic.
 *   3. `enqueueStageMove` re-reads `application.info` and refuses when a human
 *      moved the application away from the mapped AI stage.
 *
 * A completed screening therefore parks at `writeback_pending` (0032) and no TA
 * stage move occurs. The accompanying test asserts `stage_move` is never passed
 * to `claim_ashby_operation`.
 *
 * Every mutation is CAS'd on the live lease, so a worker whose lease expired or
 * was reclaimed commits nothing.
 *
 * ══ WHAT `succeeded` MEANS ══
 *
 * ══ A WAIT IS NOT A FAILURE ══
 *
 * `claim_ashby_operation` increments `attempts` at claim time, and
 * `fail_ashby_operation` reschedules a retry with NO backoff. So recording
 * "the resume ingestion has not finished yet" as a retryable FAILURE — which
 * this worker used to do — spent the operation's entire five-attempt budget in
 * roughly five poll intervals (~20-25s) and permanently failed the invite
 * before a real resume could plausibly have been downloaded, scanned and
 * parsed. The attempt bound was designed as a safety property; it functioned
 * as a deadline, and it fired on the HEALTHY path, not only on the canary's.
 *
 * Prerequisite outcomes are therefore DEFERRED, never failed: `deferOperation`
 * refunds the attempt the claim charged and reschedules behind a bounded
 * delay. The claim RPC (0035) additionally refuses to hand out an operation
 * whose prerequisites are unmet, so this path is the post-claim race backstop
 * rather than the common case. Genuine faults — `candidate_missing`,
 * `persist_failed`, an adapter throw — are still ordinary attempt-bounded
 * failures, because those are real failures.
 *
 * Minting
 * an invite only produces a SHA-256 digest, and the provider-gated email
 * channel sends nothing at all, so the only honest success is an authorized
 * human taking possession of a usable link — which happens in
 * `mark_ashby_invite_delivered` (0032), driven by the Mission Control delivery
 * endpoint. The worker either PARKS the manual channel as
 * `awaiting_manual_delivery` or records a durable, non-retryable failure with
 * a sanitized reason.
 */

import type { RuntimeWorkflowStores, OperationClaimRow } from './orchestration.js';
import {
  bindFeedbackForm,
  buildScorecard,
  HELLO_CHRISTY_SCORECARD_BINDING,
  type ScorecardFormBinding,
} from './scorecard.js';
import { autobindScorecardDimensions, composeAutoboundBinding, overallOptionsMatch } from './scorecard-autobind.js';
import type { ProbeFeedbackForm } from './probe.js';
import { materializeInvite, type MaterializationStore, type MaterializationMapping } from './materialize.js';
import type { EmailProviderState } from './invite-delivery.js';
import { isAshbyError } from './errors.js';
import {
  deferRecommendationTag,
  executeRecommendationTag,
  TAG_TRANSIENT_DEFER_SECONDS,
  TAG_VERDICT_UNREADABLE,
  type RecommendationTagAdapter,
} from './recommendation-tags.js';
import {
  BROWSER_SCREENING_RETIRED,
  legacyBrowserScreeningEnabled,
} from '../../lib/legacy-browser-screening.js';
import { hasThinCallLine, thinScorecardsEnabled, THIN_MARK_MISSING } from './thin-scorecard.js';

/**
 * `OperationWorkerDeps.onEvent` kind emitted when an invite_delivery operation
 * is terminally skipped because the legacy browser lane is retired (PR-L). The
 * runtime logs it as `ashby_legacy_browser_invite_skipped`, the same marker the
 * import path uses when it withholds the operation in the first place.
 */
export const LEGACY_INVITE_SKIPPED_EVENT = 'legacy_browser_invite_skipped';

/**
 * The ONLY operation types this runtime executes. Deliberately excludes
 * `stage_move` — see the module header.
 */
export const SUPPORTED_OPERATION_TYPES = ['invite_delivery', 'scorecard_write', 'recommendation_tag'] as const;
export type SupportedOperationType = (typeof SUPPORTED_OPERATION_TYPES)[number];

/** Operation types the runtime must never claim while no result sink exists. */
export const REFUSED_OPERATION_TYPES = ['stage_move'] as const;

/**
 * Sanitized reasons that mean "a prerequisite is not satisfied yet", NOT "this
 * delivery failed". Each is deferred without consuming an attempt.
 *
 * `candidate_missing` and `persist_failed` are deliberately absent: those are
 * genuine faults in work this operation owns, and they must stay bounded by
 * `max_attempts` rather than parking indefinitely.
 */
export const PREREQUISITE_DEFER_REASONS: ReadonlySet<string> = new Set([
  'ingestion_not_ready',
  'mapping_inactive',
]);

/** Default backoff applied to a prerequisite deferral. */
export const DEFAULT_DEFER_SECONDS = 60;

export interface OperationWorkerDeps {
  stores: RuntimeWorkflowStores;
  materialization: MaterializationStore;
  scorecard?: {
    submit(req: { applicationId: string; formDefinitionId: string; feedbackForm: Record<string, unknown> }): Promise<unknown>;
    dashboardOrigin: string;
    /**
     * Read-only form STRUCTURE for the verified form (sections/fields/types/
     * scales; never submitted feedback). Required for a v2 scorecard: the
     * auto-binder matches each metric to the Score field whose title equals
     * the metric's name. Absent ⇒ a v2 operation fails closed as
     * `form_schema_unavailable`; v1 operations never call it.
     */
    /**
     * Read-only form STRUCTURE for the v2 auto-binder. `fresh` bypasses any
     * cache — the worker asks for it before accepting an unmatched metric, so
     * a stale definition can never silently drop a metric from a card that
     * cannot be rewritten.
     */
    readFormDefinition?(formDefinitionId: string, fresh?: boolean): Promise<ProbeFeedbackForm | null>;
  };
  /**
   * The Christy verdict tag sink (0134). Supplying it selects the tag lane in
   * `runClaimedAshbyOperation`; `runAshbyOperationPass` only ever hands it to
   * that lane. The runtime supplies it only while the kill switch is on.
   */
  recommendationTag?: RecommendationTagAdapter;
  /** Resolve mapping config for a link's job. Null when no usable mapping. */
  resolveMappingForLink(applicationLinkId: string): Promise<MaterializationMapping | null>;
  /** Build the site-relative recruiter reissue path for an application. */
  reissuePathFor(externalApplicationId: string): string;
  /** Email provider gate. Stays closed until an approved provider + domain. */
  email: EmailProviderState;
  /** Opaque worker identity recorded as the operation lease owner. */
  owner: string;
  leaseSeconds: number;
  /**
   * How long a prerequisite-deferred operation waits before becoming
   * claimable again. Server-clamped to 1..3600s by the RPC. Defaults to
   * {@link DEFAULT_DEFER_SECONDS}.
   */
  deferSeconds?: number;
  /** Metadata-only observer. Never receives tokens, PII, or provider text. */
  onEvent?: (event: { kind: string; operationType: string; code?: string }) => void;
  nowMs?: () => number;
}

export type OperationRunOutcome =
  | { claimed: false }
  | {
      claimed: true;
      operationType: string;
      committed: boolean;
      staleLease: boolean;
      /** Sanitized outcome code — safe to log. */
      code: string;
    };

/**
 * Resolve the delivery channel for a claimed invite_delivery operation.
 *
 * The channel is encoded in the operation key by `inviteDeliveryOperationKey`
 * as `ashby:invite:<application>:<channel>:<invite>`. Reading it from the KEY
 * (rather than from the mapping's delivery mode) is what makes
 * `delivery_mode='both'` correct: it enqueues two operations, and each must
 * resolve to its own channel. Deriving the channel from the mapping instead
 * collapsed both to `manual` and completed the email operation as a manual
 * success — review finding M1.
 *
 * A key we cannot parse falls back to the mapping mode, and an ambiguous
 * `both` with no usable key falls back to `manual` (the only channel that can
 * actually deliver) rather than silently claiming the email channel worked.
 */
export function channelForOperationKey(
  operationKey: string | null,
  deliveryMode: 'email' | 'manual' | 'both',
): 'email' | 'manual' {
  if (typeof operationKey === 'string') {
    const parts = operationKey.split(':');
    for (const part of parts) {
      if (part === 'email') return 'email';
      if (part === 'manual') return 'manual';
    }
  }
  return deliveryMode === 'email' ? 'email' : 'manual';
}

/**
 * Claim at most one operation of the selected lane and execute it under its
 * lease. Returns `{claimed:false}` when the queue is empty. Never throws.
 */
export async function runClaimedAshbyOperation(
  deps: OperationWorkerDeps,
): Promise<OperationRunOutcome> {
  // The tag lane's deadline counts from here. Read BEFORE the claim: the lease
  // starts at or after this instant, so the deadline errs early, never late.
  // Only that lane reads the clock here; the others are untouched.
  const claimedAtMs = deps.recommendationTag ? (deps.nowMs ? deps.nowMs() : Date.now()) : undefined;
  let claim: OperationClaimRow | null;
  try {
    claim = await deps.stores.claimOperation(
      deps.recommendationTag ? 'recommendation_tag' : deps.scorecard ? 'scorecard_write' : 'invite_delivery',
      deps.owner,
      deps.leaseSeconds,
    );
  } catch {
    return { claimed: false };
  }
  if (!claim) return { claimed: false };

  const deferSeconds = deps.deferSeconds ?? DEFAULT_DEFER_SECONDS;

  const emit = (kind: string, code?: string): void => {
    if (!deps.onEvent) return;
    try { deps.onEvent({ kind, operationType: claim!.operationType, code }); } catch { /* never break */ }
  };

  try {
    const link = await deps.stores.readLink(claim.applicationLinkId);
    if (!link) {
      const r = await deps.stores.failOperation(claim.id, claim.leaseToken, 'link_missing', false);
      return {
        claimed: true, operationType: claim.operationType, committed: false,
        staleLease: r === 'not_owned', code: 'link_missing',
      };
    }

    // Terminal re-check under the lease. The 0032 claim RPC already excludes
    // terminal links, but a withdrawal can land between claim and execution.
    if (link.terminalState) {
      const r = await deps.stores.failOperation(claim.id, claim.leaseToken, 'terminal_cancel', false);
      emit('blocked', 'terminal_cancel');
      return {
        claimed: true, operationType: claim.operationType, committed: false,
        staleLease: r === 'not_owned', code: 'blocked_terminal',
      };
    }

    // Everything after the scorecard branch is invite code, so this lane returns
    // here. The executor classifies its own errors: it must not reach this
    // function's catch, which makes a timeout terminal. It gets the claim time
    // and the lease, so it can finish (or wait) before the lease runs out.
    if (claim.operationType === 'recommendation_tag') {
      if (!deps.recommendationTag) {
        const r = await deps.stores.failOperation(claim.id, claim.leaseToken, 'recommendation_tag_sink_unavailable', false);
        return { claimed: true, operationType: claim.operationType, committed: false, staleLease: r === 'not_owned', code: 'recommendation_tag_sink_unavailable' };
      }
      return await executeRecommendationTag(claim, {
        stores: deps.stores,
        adapter: deps.recommendationTag,
        nowMs: deps.nowMs,
        onEvent: deps.onEvent,
        claimedAtMs,
        leaseSeconds: deps.leaseSeconds,
      });
    }

    if (claim.operationType === 'scorecard_write') {
      if (!deps.scorecard || !deps.stores.readScorecardSource) {
        const r = await deps.stores.failOperation(claim.id, claim.leaseToken, 'scorecard_sink_unavailable', false);
        return { claimed: true, operationType: claim.operationType, committed: false, staleLease: r === 'not_owned', code: 'scorecard_sink_unavailable' };
      }
      const source = await deps.stores.readScorecardSource(
        claim.applicationLinkId,
        claim.sourceSessionId,
      );
      if (!source) {
        const r = await deps.stores.failOperation(claim.id, claim.leaseToken, 'assessment_missing', true);
        return { claimed: true, operationType: claim.operationType, committed: false, staleLease: r === 'not_owned', code: 'assessment_missing' };
      }
      // C3 (0114 §4): while ASHBY_THIN_SCORECARDS_ENABLED is OFF, an operation
      // enqueued before its source was graded (or whose source was regraded)
      // must never write an INSUFFICIENT-evidence interview to Ashby.
      // Non-retryable: retrying cannot add evidence (an admin retries it in
      // Mission Control once the switch is back on). With it on (request 2A)
      // a thin source is written, marked as thin.
      const thin = source.evidenceGrade === 'insufficient';
      if (thin && !thinScorecardsEnabled()) {
        const r = await deps.stores.failOperation(claim.id, claim.leaseToken, 'evidence_insufficient', false);
        return { claimed: true, operationType: claim.operationType, committed: false, staleLease: r === 'not_owned', code: 'evidence_insufficient' };
      }
      const built = buildScorecard(source, { min: 1, max: 4 });
      if (!built.ok) {
        const r = await deps.stores.failOperation(claim.id, claim.leaseToken, `scorecard_${built.reason}`, false);
        return { claimed: true, operationType: claim.operationType, committed: false, staleLease: r === 'not_owned', code: `scorecard_${built.reason}` };
      }
      // M1 (request 2A): a thin card can never reach Ashby without its thin
      // line. The worker rebuilds the card from the source and never compares
      // the stored marker, so the content itself is checked. Non-retryable:
      // the same source would build the same card.
      if (thin && !hasThinCallLine(built.scorecard.summary)) {
        const r = await deps.stores.failOperation(claim.id, claim.leaseToken, THIN_MARK_MISSING, false);
        emit('blocked', THIN_MARK_MISSING);
        return { claimed: true, operationType: claim.operationType, committed: false, staleLease: r === 'not_owned', code: THIN_MARK_MISSING };
      }
      // ── Which binding? ────────────────────────────────────────────────
      // v1: the verified static table, unchanged.
      // v2: the FIXED fields from the static binding plus dimension fields
      // AUTO-BOUND by name from the form's live definition (#275). The form
      // read is a transient dependency: when it is unavailable the operation is
      // failed RETRYABLE and tries again later, rather than submitting a card
      // with every metric silently dropped. A definition that does not
      // describe the verified form refuses the whole binding (fail closed).
      let binding: ScorecardFormBinding = HELLO_CHRISTY_SCORECARD_BINDING;
      if (source.schemaVersion === 2) {
        // A form the tenant's API cannot serve right now is a WAIT, not a
        // failure: DEFER (refunding the attempt the claim charged) so a brief
        // provider blip cannot burn max_attempts in ~25 seconds and strand a
        // scorecard that can never be written again.
        const deferFormRead = async () => {
          const r = await deps.stores.deferOperation(claim.id, claim.leaseToken, 'form_schema_unavailable', deferSeconds);
          emit('deferred', 'form_schema_unavailable');
          return { claimed: true as const, operationType: claim.operationType, committed: false, staleLease: r === 'not_owned', code: 'form_schema_unavailable' };
        };
        if (!deps.scorecard.readFormDefinition || !HELLO_CHRISTY_SCORECARD_BINDING.formDefinitionId) {
          return deferFormRead();
        }
        const formId = HELLO_CHRISTY_SCORECARD_BINDING.formDefinitionId;
        const readFormDefinition = deps.scorecard.readFormDefinition;
        const readForm = async (fresh: boolean): Promise<ProbeFeedbackForm | null> => {
          try {
            return await readFormDefinition(formId, fresh);
          } catch {
            return null;
          }
        };
        let form = await readForm(false);
        if (!form || !form.schemaAvailable) return deferFormRead();
        const metrics = built.scorecard.dimensions
          .filter((d) => typeof d.name === 'string' && d.name.length > 0)
          .map((d) => ({ key: d.key, name: d.name as string }));
        let autobind = autobindScorecardDimensions(form, metrics);
        // A cached definition can be up to a few minutes old. Rather than write
        // an irretractable card that drops a metric the recruiter has just
        // added a field for, re-read the definition uncached and re-bind before
        // accepting ANY unmatched metric. The same holds for the Overall
        // Recommendation guard below (M029 D10): its failure is permanent, so
        // it is never decided on a cached read. An admin who fixes the options
        // in Ashby and clicks Retry straight away must not fail again on the
        // old form and burn another attempt.
        if (autobind.unmatched.length > 0 || !overallOptionsMatch(HELLO_CHRISTY_SCORECARD_BINDING, form)) {
          const fresh = await readForm(true);
          if (!fresh || !fresh.schemaAvailable) return deferFormRead();
          form = fresh;
          autobind = autobindScorecardDimensions(form, metrics);
        }
        const composed = composeAutoboundBinding(HELLO_CHRISTY_SCORECARD_BINDING, form, autobind);
        if (!composed) {
          const r = await deps.stores.failOperation(claim.id, claim.leaseToken, 'form_definition_mismatch', false);
          emit('blocked', 'form_definition_mismatch');
          return { claimed: true, operationType: claim.operationType, committed: false, staleLease: r === 'not_owned', code: 'form_definition_mismatch' };
        }
        // M029 D10: HIKU writes the verdict as the option value "1".."4". If
        // the live Overall Recommendation does not offer exactly those, the
        // value would be rejected or mean something else on a card that cannot
        // be retracted. Checked on an UNCACHED read (above), so it is
        // permanent: retrying cannot change the form; an admin fixes it (the
        // binding preview lists the field's options) and then retries.
        if (!overallOptionsMatch(HELLO_CHRISTY_SCORECARD_BINDING, form)) {
          const r = await deps.stores.failOperation(claim.id, claim.leaseToken, 'overall_options_mismatch', false);
          emit('blocked', 'overall_options_mismatch');
          return { claimed: true, operationType: claim.operationType, committed: false, staleLease: r === 'not_owned', code: 'overall_options_mismatch' };
        }
        // A card carrying NO metric score at all is worse than no card: the
        // scorecard cannot be retracted or rewritten, so writing one before the
        // form has any matching field loses every per-metric score forever.
        // Fail closed and let a recruiter fix the form titles (the Mission
        // Control binding preview names exactly which ones).
        if (metrics.length > 0 && autobind.matched.length === 0) {
          const r = await deps.stores.failOperation(claim.id, claim.leaseToken, 'no_metric_fields_bound', false);
          emit('blocked', 'no_metric_fields_bound');
          return { claimed: true, operationType: claim.operationType, committed: false, staleLease: r === 'not_owned', code: 'no_metric_fields_bound' };
        }
        // Counts only — a metric NAME is tenant configuration, not for logs.
        emit('scorecard_autobind', `matched_${autobind.matched.length}_unmatched_${autobind.unmatched.length}`);
        binding = composed;
      }
      const bound = bindFeedbackForm(built.scorecard, binding, deps.scorecard.dashboardOrigin);
      if (!bound.ok || !source.externalApplicationId) {
        const reason = bound.ok ? 'application_id_missing' : bound.reason;
        const r = await deps.stores.failOperation(claim.id, claim.leaseToken, reason, false);
        return { claimed: true, operationType: claim.operationType, committed: false, staleLease: r === 'not_owned', code: reason };
      }
      await deps.scorecard.submit({
        applicationId: source.externalApplicationId,
        formDefinitionId: bound.formDefinitionId,
        feedbackForm: bound.feedbackForm,
      });
      const r = await deps.stores.completeOperation(claim.id, claim.leaseToken, 'scorecard_submitted', claim.marker);
      emit('scorecard_submitted', r === 'ok' ? 'scorecard_submitted' : 'stale_lease');
      return { claimed: true, operationType: claim.operationType, committed: r === 'ok', staleLease: r !== 'ok', code: 'scorecard_submitted' };
    }

    // PR-L (R1 plan 8.5 step 2, D12): once the legacy browser lane is retired
    // nothing here may mint a browser session or invite. An invite_delivery
    // operation enqueued before the retirement, or deferred across it
    // (ingestion_not_ready, mapping_inactive), must not reach materializeInvite:
    // it would insert a call_sessions row (mode 'browser') and a 24 h
    // candidate_invites row for a lane that answers 410, and the drain could then
    // never close. Checked BEFORE the mapping lookup so a paused mapping cannot
    // keep deferring it forever. Terminal and non-retryable: no retry can bring
    // the lane back. After a rollback, Mission Control "Get invite link" issues a
    // fresh invite per workflow.
    if (!legacyBrowserScreeningEnabled()) {
      const r = await deps.stores.failOperation(
        claim.id, claim.leaseToken, BROWSER_SCREENING_RETIRED, false,
      );
      emit(LEGACY_INVITE_SKIPPED_EVENT, BROWSER_SCREENING_RETIRED);
      return {
        claimed: true, operationType: claim.operationType, committed: false,
        staleLease: r === 'not_owned', code: BROWSER_SCREENING_RETIRED,
      };
    }

    const mapping = await deps.resolveMappingForLink(claim.applicationLinkId);
    if (!mapping) {
      // A mapping paused between claim and execution. Waiting for a recruiter
      // to resume it is not a delivery failure, and charging it as one meant a
      // pause lasting longer than ~25 seconds permanently failed every
      // in-flight invite.
      const r = await deps.stores.deferOperation(
        claim.id, claim.leaseToken, 'mapping_inactive', deferSeconds,
      );
      emit('deferred', 'mapping_inactive');
      return {
        claimed: true, operationType: claim.operationType, committed: false,
        staleLease: r === 'not_owned', code: 'mapping_inactive',
      };
    }

    const ingestion = await deps.stores.readIngestion(claim.applicationLinkId);
    const result = await materializeInvite({
      store: deps.materialization,
      mapping,
      channel: channelForOperationKey(claim.operationKey, mapping.deliveryMode),
      link: {
        id: link.id,
        externalApplicationId: link.externalApplicationId,
        candidateId: link.candidateId,
        sessionId: link.sessionId,
        inviteId: link.inviteId,
        terminalState: link.terminalState,
      },
      ingestionState: ingestion?.state ?? null,
      // "Is this application resume-backed?" is answered by the LINK's handle,
      // not by the existence of an ingestion row: `runImport` seeds an
      // ingestion row for EVERY link, so the row-existence test was always
      // true and a no-resume application would have waited forever for an
      // ingestion that had nothing to ingest.
      noResume: link.externalResumeFileHandle == null,
      email: deps.email,
      recruiterReissuePath: deps.reissuePathFor(link.externalApplicationId),
      nowMs: deps.nowMs,
    });

    if (result.delivery === 'not_ready') {
      const reason = result.reason ?? 'not_ready';
      if (PREREQUISITE_DEFER_REASONS.has(reason)) {
        // A WAIT, not a failure: refund the attempt the claim charged and
        // come back after a bounded delay. With the 0035 claim gate in place
        // this is the post-claim race only.
        const r = await deps.stores.deferOperation(claim.id, claim.leaseToken, reason, deferSeconds);
        emit('deferred', reason);
        return {
          claimed: true, operationType: claim.operationType, committed: false,
          staleLease: r === 'not_owned', code: reason,
        };
      }
      // A genuine fault in work this operation owns (`candidate_missing`,
      // `persist_failed`). Retryable and attempt-bounded, as before.
      const r = await deps.stores.failOperation(claim.id, claim.leaseToken, reason, true);
      emit('retry', reason);
      return {
        claimed: true, operationType: claim.operationType, committed: false,
        staleLease: r === 'not_owned', code: reason,
      };
    }

    // The external anchor is an OPAQUE invite row id — never the token, never a
    // URL, never contact data.
    const anchor = result.inviteId ?? null;

    // ── The manual channel does NOT complete here (review finding B1) ──────
    // Minting the invite only produces a SHA-256 digest; the plaintext is
    // deliberately never returned, logged, or persisted. Until an authorized
    // admin actually obtains a usable link through the Mission Control
    // delivery endpoint, no recruiter can contact the candidate — so
    // completing the operation as `succeeded` here would report success for
    // work that has not happened. It parks instead, and the delivery endpoint
    // moves it to `succeeded` when the link is genuinely handed over.
    if (result.channel === 'manual' && result.delivery === 'manual_reissue') {
      const parked = await deps.stores.parkOperationAwaitingDelivery(claim.id, claim.leaseToken, anchor);
      emit(parked === 'ok' ? 'awaiting_manual_delivery' : 'stale_lease', 'awaiting_manual_delivery');
      return {
        claimed: true, operationType: claim.operationType,
        // `committed` means the operation reached its intended durable state,
        // which for the manual channel is `awaiting_manual_delivery`.
        committed: parked === 'ok', staleLease: parked !== 'ok',
        code: 'awaiting_manual_delivery',
      };
    }

    // ── Nothing else delivered anything, so nothing else may say `succeeded` ─
    // Every remaining outcome is a delivery that provably did NOT happen:
    //   blocked_provider — the email channel is provider-gated and there is no
    //                      transport wired at all, so zero mail was sent;
    //   blocked_terminal — the application went terminal under the lease;
    //   invalid_reissue_path — the manual artifact could not even be shaped.
    // Completing these as `succeeded` would report success for work that did
    // not occur — the exact untruthfulness the manual channel was repaired for
    // (review finding B1), and it would make Mission Control show a delivered
    // email that no candidate ever received. They are instead recorded as a
    // durable, NON-retryable failure carrying the sanitized reason, which is
    // an admin-visible signal that the mapping needs a decision (switch to the
    // manual channel, or wait for an approved provider). `succeeded` on an
    // invite_delivery operation now means exactly one thing: an authorized
    // human took possession of a usable link.
    const blockedCode = result.reason ?? result.delivery;
    const blocked = await deps.stores.failOperation(claim.id, claim.leaseToken, blockedCode, false);
    emit('blocked', result.delivery);
    return {
      claimed: true, operationType: claim.operationType,
      committed: false, staleLease: blocked === 'not_owned',
      code: result.delivery,
    };
  } catch (error) {
    // The tag executor settles every error itself, so what reaches here for a
    // tag is a database error BEFORE it: the link read, or the write recording
    // link_missing or terminal_cancel. Failing that retryable below reschedules
    // with no backoff and no refund, so one brownout would spend every attempt
    // in about 25 s. The tag waits instead, as its own link read does.
    if (claim.operationType === 'recommendation_tag') {
      try {
        return await deferRecommendationTag(
          claim,
          { stores: deps.stores, nowMs: deps.nowMs, onEvent: deps.onEvent },
          TAG_VERDICT_UNREADABLE,
          TAG_TRANSIENT_DEFER_SECONDS,
        );
      } catch {
        return {
          claimed: true, operationType: claim.operationType, committed: false,
          staleLease: false, code: TAG_VERDICT_UNREADABLE,
        };
      }
    }
    // Preserve only the Ashby client's already-sanitized taxonomy. A provider
    // success:false is permanent unless the client explicitly classified it
    // retriable; retrying the identical invalid scorecard five times obscured
    // the owner-call failure and could never heal it.
    const endpoint = isAshbyError(error)
      ? error.endpointCodes.find((code) => /^[a-z0-9_.:-]{1,40}$/.test(code.toLowerCase()))?.toLowerCase()
      : undefined;
    const code = isAshbyError(error)
      ? (`ashby_${error.category}${endpoint ? `:${endpoint}` : ''}`).slice(0, 64)
      : 'operation_error';
    const retryable = isAshbyError(error) ? error.retriable : true;
    try {
      const r = await deps.stores.failOperation(claim.id, claim.leaseToken, code, retryable);
      return {
        claimed: true, operationType: claim.operationType, committed: false,
        staleLease: r === 'not_owned', code,
      };
    } catch {
      return {
        claimed: true, operationType: claim.operationType, committed: false,
        staleLease: false, code,
      };
    }
  }
}

/**
 * Poll every supported operation lane once.
 *
 * Supplying an adapter to `runClaimedAshbyOperation` selects that adapter's lane.
 * The runtime previously supplied the scorecard adapter unconditionally, which
 * meant the invite lane was never polled and every candidate invite remained
 * pending forever. Keep the lanes explicit and run each on every scheduler pass
 * so none can starve another: each pass receives only its own adapter.
 *
 * The tag lane runs AFTER the scorecard lane, so in the normal case a candidate's
 * scorecard is written first. It has no dependency on it: see migration 0134.
 */
export async function runAshbyOperationPass(
  deps: OperationWorkerDeps,
): Promise<{ invite: OperationRunOutcome; scorecard: OperationRunOutcome; recommendationTag: OperationRunOutcome }> {
  const { scorecard, recommendationTag, ...inviteDeps } = deps;
  const invite = await runClaimedAshbyOperation(inviteDeps);
  const scorecardOutcome = scorecard
    ? await runClaimedAshbyOperation({ ...inviteDeps, scorecard })
    : { claimed: false as const };
  const recommendationTagOutcome = recommendationTag
    ? await runClaimedAshbyOperation({ ...inviteDeps, recommendationTag })
    : { claimed: false as const };
  return { invite, scorecard: scorecardOutcome, recommendationTag: recommendationTagOutcome };
}
