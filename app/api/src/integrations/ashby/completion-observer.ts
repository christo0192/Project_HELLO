/**
 * ashby/completion-observer.ts — the production caller for `writeback_pending`.
 *
 * Review finding H1: migration 0032 shipped `mark_ashby_writeback_pending`,
 * the `writeback_pending` lifecycle value, and the store adapter — and
 * NOTHING called any of them. The runbook claimed a completed screening
 * "therefore parks"; in fact nothing observed completion at all, and the two
 * tests asserted stubs the tests themselves had written. This module is the
 * missing observer.
 *
 * WHERE IT HOOKS. `services/assessment.ts` `runAssessmentImpl` is the
 * authoritative terminal path: it refuses to run unless the session is
 * `completed` with `terminal_reason = 'conversation_complete'`, and it only
 * reaches the end after the assessment row is durably inserted. Hooking there
 * means a failed, cancelled, expired, abandoned, or still-running session can
 * never be marked complete — the guard is upstream of us and we inherit it.
 *
 * WHAT IT DOES. It parks the Ashby application link as `writeback_pending`
 * and, when the approved sink is configured, asks the durable store to enqueue
 * exactly one scorecard-write operation. It then asks for the Christy verdict
 * tag operation (0134). A thin call (evidence graded `insufficient`) takes the
 * same path since request 2A while ASHBY_THIN_SCORECARDS_ENABLED is on: its
 * card is written to Ashby marked as thin (thin-scorecard.ts). With the switch
 * off it takes the held path: parked for a human, no scorecard, but its raw
 * verdict is still tagged with that lean (M028), and one with no verdict still
 * takes a stale tag off. The operation worker owns every provider mutation.
 * No stage move, auto-reject, or email is ever enqueued.
 *
 * FAILURE POSTURE. The observer is best-effort with respect to scoring: a
 * failure here must never lose a completed assessment, which is the primary
 * product artifact. It is idempotent (the RPC returns `already_pending` on a
 * second call).
 *
 * Because it is best-effort, a park CAN fail to land, and that must not be
 * knowable only from a log line. `MissionControlWorkflow.sessionStatus` carries
 * the screening session's status, so a workflow whose session is `completed`
 * while its lifecycle is not `writeback_pending` (and which is not terminal) is
 * visible as exactly that case in the Mission Control list and is flagged in
 * the web UI. Re-parking is idempotent, so the state is recoverable. Nothing
 * downstream waits on `writeback_pending` — there is no result sink at all —
 * so a missed park is a bookkeeping inaccuracy, not a halted workflow.
 */

import { createLogger } from '../../lib/logger.js';
import type { EvidenceGradeValue } from '../../lib/scorecards/evidence.js';
import { thinScorecardsEnabled } from './thin-scorecard.js';
import type { ScorecardEnqueueOptions } from './orchestration.js';

const logger = createLogger('ashby-completion');

/** The reason recorded on every park. Stable and greppable. */
export const NO_RESULT_SINK_REASON = 'no_verified_result_sink';

/**
 * C3 (0114 §4): the park reason for an INSUFFICIENT-evidence screening while
 * ASHBY_THIN_SCORECARDS_ENABLED is OFF. The link is parked `writeback_pending`
 * for a human, and NO scorecard write is enqueued. Only its Christy tag goes:
 * since M028 the tag follows the raw verdict's lean whatever the evidence
 * grade. With the switch on (request 2A) a thin call is parked
 * `scorecard_write_pending` like any other and its card is enqueued, marked as
 * thin; this reason is not used.
 * (`mark_ashby_writeback_pending` answers `already_pending` without persisting
 * a new reason, so Mission Control derives "held for evidence" by a JOIN on
 * the assessment's grade, never from this string.)
 */
export const EVIDENCE_INSUFFICIENT_REVIEW_REASON = 'evidence_insufficient_review';

/** Narrow store seam — satisfied by `RuntimeWorkflowStores`. */
export interface CompletionStore {
  markWritebackPending(applicationLinkId: string, reason: string): Promise<{ status: string }>;
  enqueueScorecardWrite?(
    applicationLinkId: string,
    sessionId: string,
    opts?: ScorecardEnqueueOptions,
  ): Promise<{ status: string }>;
  enqueueRecommendationTag?(applicationLinkId: string, sessionId: string): Promise<{ status: string }>;
}

/** Resolve the Ashby application link bound to a screening session, if any. */
export interface AshbyLinkLookup {
  /** Returns the link id + terminal state for a session, or null when the
   *  session is not Ashby-originated (the overwhelmingly common case). */
  findLinkBySessionId(sessionId: string): Promise<
    { id: string; terminalState: string | null } | null
  >;
}

export interface CompletionObserverDeps {
  lookup: AshbyLinkLookup;
  stores: CompletionStore;
}

/** Per-call facts about the assessment that just landed. */
export interface CompletionObserverOptions {
  /**
   * The persisted (or, on a stale schema, in-memory) evidence grade of the
   * revision. Absent or `decision` keeps the pre-0114 path unchanged.
   */
  evidenceGrade?: EvidenceGradeValue | null;
}

export type CompletionObserverOutcome =
  | { status: 'not_ashby' }
  | { status: 'blocked_terminal' }
  | { status: 'parked'; applicationLinkId: string }
  | { status: 'already_pending'; applicationLinkId: string }
  | { status: 'held_insufficient_evidence'; applicationLinkId: string }
  | { status: 'error' };

/**
 * Ask for the Christy verdict tag operation. Its own try/catch: a tag problem
 * can never change the observer's outcome or touch the scorecard path.
 */
async function enqueueTagBestEffort(
  stores: CompletionStore,
  applicationLinkId: string,
  sessionId: string,
): Promise<void> {
  try {
    await stores.enqueueRecommendationTag?.(applicationLinkId, sessionId);
  } catch {
    logger.warn('unknown_event', {
      error_category: 'ashby_completion_observer',
      error_type: 'recommendation_tag_enqueue_failed',
    });
  }
}

/**
 * Park a completed Ashby-linked screening as `writeback_pending`.
 *
 * Never throws: the caller is the assessment path, and a bookkeeping failure
 * must not discard a scored assessment.
 */
export async function observeAshbyCompletion(
  sessionId: string,
  deps: CompletionObserverDeps,
  options: CompletionObserverOptions = {},
): Promise<CompletionObserverOutcome> {
  try {
    const link = await deps.lookup.findLinkBySessionId(sessionId);
    // Not an Ashby-originated session — the ordinary recruiter-upload path.
    if (!link) return { status: 'not_ashby' };

    // A withdrawn/deleted/cancelled application is already terminal. Parking it
    // would overwrite that terminal record with a "waiting to publish" state
    // that is not true, so we refuse — as does the RPC itself.
    if (link.terminalState) return { status: 'blocked_terminal' };

    // C3: with the thin-scorecard switch OFF, an insufficient-evidence row is
    // HELD — parked for a human with its own reason, and the scorecard write is
    // never enqueued from here. With it on (request 2A) the row takes the
    // normal branch below, and the store writes its card marked as thin.
    if (options.evidenceGrade === 'insufficient' && !thinScorecardsEnabled()) {
      const held = await deps.stores.markWritebackPending(link.id, EVIDENCE_INSUFFICIENT_REVIEW_REASON);
      if (held.status === 'ok' || held.status === 'already_pending') {
        await enqueueTagBestEffort(deps.stores, link.id, sessionId);
        return { status: 'held_insufficient_evidence', applicationLinkId: link.id };
      }
      if (held.status === 'blocked_terminal') return { status: 'blocked_terminal' };
      return { status: 'error' };
    }

    const result = await deps.stores.markWritebackPending(link.id, 'scorecard_write_pending');
    if (result.status === 'ok' || result.status === 'already_pending') {
      // Optional keeps legacy/test stores compatible. Production enqueues only
      // after the assessment row exists and dedupes by deterministic marker.
      // A scorecard throw still reaches the catch below, as it always has; the
      // `finally` only means the tag is still attempted first.
      try {
        await deps.stores.enqueueScorecardWrite?.(link.id, sessionId);
      } finally {
        await enqueueTagBestEffort(deps.stores, link.id, sessionId);
      }
    }
    if (result.status === 'ok') return { status: 'parked', applicationLinkId: link.id };
    if (result.status === 'already_pending') {
      return { status: 'already_pending', applicationLinkId: link.id };
    }
    if (result.status === 'blocked_terminal') return { status: 'blocked_terminal' };
    return { status: 'error' };
  } catch {
    // Sanitized: the underlying message can carry connection/row detail.
    logger.warn('unknown_event', {
      error_category: 'ashby_completion_observer',
      error_type: 'park_failed',
    });
    return { status: 'error' };
  }
}
