/**
 * lib/ta-pending-agent/config.ts — the TA-pending assistant's switch and its fixed limits (M059).
 *
 * TA_PENDING_AGENT_ENABLED  `on` (trimmed, any case) turns the assistant on; anything else, or unset, is off.
 *                           Read at the moment of use. Off: every route answers 404 `not_found` and no run
 *                           starts. Runs live in memory only, so turning it off loses nothing stored.
 *
 * The assistant also needs the TA decision (CANDIDATE_TA_DECISION): "TA pending" has no meaning without it, so
 * the routes answer 404 while that switch is off too.
 */
import { isTaDecisionEnabled } from '../candidate-ta-decision.js';

// The env-contract checker scans for `process.env.<VAR>` literals.
const _contractVisibleEnvReads = [process.env.TA_PENDING_AGENT_ENABLED];
void _contractVisibleEnvReads;

/** The switch from a raw value: exactly `on` (trimmed, any case) is on. */
export function parseTaPendingAgentSwitch(raw: unknown): boolean {
  return typeof raw === 'string' && raw.trim().toLowerCase() === 'on';
}

/** Whether the assistant is usable now: its own switch and the TA decision it works on. */
export function isTaPendingAgentEnabled(source: NodeJS.ProcessEnv = process.env): boolean {
  return parseTaPendingAgentSwitch(source.TA_PENDING_AGENT_ENABLED) && isTaDecisionEnabled();
}

/** The cost and load guard (BRIEF "Hard rules"). */
export const TA_AGENT_LIMITS = Object.freeze({
  /** Candidates judged per run (newest scored first); the rest are counted in `left_out.over_cap`. */
  maxCandidates: 150,
  /** Model calls in flight at once within one run. */
  parallel: 6,
  /** One model call's timeout. */
  callTimeoutMs: 60_000,
  /** The whole run's deadline. */
  runDeadlineMs: 8 * 60_000,
  /** Running runs in the process. */
  maxRunningInProcess: 2,
  /** Transcript characters per candidate (the start and the end are kept). */
  transcriptChars: 24_000,
  /** How long a finished run is kept. */
  keepFinishedMs: 30 * 60_000,
  /** Runs kept in memory. */
  maxRunsInMemory: 20,
  /** The list is read in pages of this size, up to the list's own offset cap. */
  listPageSize: 50,
  /** The longest reason shown. */
  reasonChars: 200,
  /** The longest title. */
  titleChars: 40,
  /** The bucket name limit (0225 chk_candidate_buckets_name: 1..60 characters). */
  bucketNameChars: 60,
});
