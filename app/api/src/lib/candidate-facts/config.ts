/**
 * lib/candidate-facts/config.ts — the switch and the bounds of the Candidates list read model
 * (M045 S9).
 *
 * CANDIDATE_LIST_MODE (one switch, read at use, so an operator flip needs no code change):
 *   legacy  (the default, also any unknown or empty value): nothing of the read model runs. No
 *           refresher, no drift check, no shadow comparison; the list is exactly as before.
 *   shadow  the refresher and the hourly drift check run, and 1 list request in 10 is compared
 *           with the stored facts after its answer has gone out (counts only in the log).
 *   server  the refresher and the drift check run, as in shadow, WITHOUT the sampled comparison. In
 *           this slice nothing else differs: no endpoint reads the facts yet. Slice S10 adds the list
 *           endpoints that answer from the read model only in this mode, and slice S11 makes the web
 *           use them only when /api/me says the mode is `server`. Turn it on only after shadow mode
 *           and the complete comparison (scripts/candidate-facts-compare.ts) report zero mismatches.
 * Way back from either: set it to `legacy` (or unset it) and restart; the stored facts are left as
 * they are and are refreshed again when the switch returns.
 *
 * LIST_READ_REPAIR_MS: how long a list, facets or review-next read may spend refreshing dirty
 * rows before it answers (design 3m: 150 ms, bounded by time, not by rows). Clamped 0..2000;
 * 0 turns read repair off.
 */

import { isTaDecisionEnabled } from '../candidate-ta-decision.js';

export type CandidateListMode = 'legacy' | 'shadow' | 'server';

export const CANDIDATE_LIST_MODES: readonly CandidateListMode[] = ['legacy', 'shadow', 'server'];

/**
 * The derivation version of the stored facts. Bump it whenever the code that derives a fact
 * changes (lib/candidate-list-enrichment.ts, the phone progress reduction, review-marks.ts or
 * status-key.ts): the drift check then marks every row whose version differs, and the refresher
 * rebuilds them range by range.
 *
 * 2 (0194): the facts hold the legacy row's `rubric`; every stored row of version 1 is rebuilt, and the
 * read model is not ready (readiness `other_version`) until the last one is.
 *
 * 3 (0195): status-key.ts maps `abandoned_no_answer` / `pre_consent_hangup_limit` to its own key,
 * `abandoned_hung_up`. Production applies 0195 before this API deploys, so a row closed in between
 * was stored under the old key; every stored row of version 2 is rebuilt, and the read model is not
 * ready (readiness `other_version`) until the last one is.
 *
 * 4 (0198): the facts hold the legacy row's `ta_decision`, and the version also folds in the
 * CANDIDATE_TA_DECISION switch (factsVersion below), so a flip of it rebuilds every stored row.
 *
 * 5 (no migration): `waiting_since` holds the date added (`created_at`) for every candidate, not only
 * those still in progress (status-key.ts addedAtOf), for the list's Date column. Versions 20 to 23, which
 * no earlier version used; every stored row of version 4 is rebuilt, and the read model is not ready
 * (readiness `other_version`) until the last one is.
 *
 * 6 (0207): the facts hold the candidate group (staff and viewer), its Disconnected sub-status and the
 * scorecard date (candidate-group.ts, over the Ashby position of candidate_ashby_positions), written by
 * apply_v4. Versions 24 to 27, which no earlier version used; every stored row of version 5 is rebuilt,
 * and the read model is not ready (readiness `other_version`) until the last one is: meanwhile the web
 * keeps the legacy list, which computes the groups itself, so no count is ever taken from half-built rows.
 */
export const FACTS_DERIVATION_VERSION = 6;

export interface CandidateFactsConfig {
  mode: CandidateListMode;
  /** Read repair budget per request (ms). 0 = off. */
  readRepairMs: number;
  /** Marks claimed per refresher pass. */
  batchSize: number;
  /** Marks claimed per read-repair round (design 3m: batches of 50). */
  readRepairBatchSize: number;
  /** Lease on a claim (s): a crashed refresher's marks are claimable again after it. */
  leaseSeconds: number;
  /** Refresher base cadence while it has work (ms); idle it backs off to the scheduler ceiling (60 s). */
  refreshIntervalMs: number;
  /** How often the drift loop wakes to see whether a drift pass is due (ms). */
  driftTickMs: number;
  /** A full drift pass (every candidate, then the cube rebuild) runs at most this often (ms). */
  driftEveryMs: number;
  /** Candidates per drift range (one RPC). */
  driftRange: number;
  /** Time a drift tick may spend before it stops and continues next tick (ms). */
  driftTickBudgetMs: number;
  /** Shadow: one list request in this many is compared. */
  shadowSampleEvery: number;
}

/** The mode from a raw value: anything but `shadow` / `server` (trimmed, any case) is `legacy`. */
export function parseCandidateListMode(raw: unknown): CandidateListMode {
  const value = typeof raw === 'string' ? raw.trim().toLowerCase() : '';
  return value === 'shadow' || value === 'server' ? value : 'legacy';
}

/** The read repair budget from a raw value: a whole number of ms in 0..2000, else the default 150. */
export function parseReadRepairMs(raw: unknown): number {
  if (typeof raw !== 'string' || raw.trim() === '') return 150;
  const n = Number(raw.trim());
  if (!Number.isInteger(n) || n < 0) return 150;
  return Math.min(n, 2000);
}

/**
 * The facts version the refresher writes and the drift check expects: the derivation version, with
 * the TA decision switch in the second bit and the phone flag in the lowest. PHONE_SCREENING_ENABLED
 * decides whether the list reads the phone tables at all (off: every candidate reads as never dialled),
 * and CANDIDATE_TA_DECISION whether the TA decision is read and written (0198), so a flip of either
 * changes stored facts; folding both into the version makes the drift check rebuild them all.
 * Version 4 answers 16 to 19, which no earlier version (2 to 7) used; version 5 answers 20 to 23; version 6
 * answers 24 to 27.
 */
export function factsVersion(
  phoneScreeningEnabled = process.env.PHONE_SCREENING_ENABLED === 'true',
  taDecisionEnabled = isTaDecisionEnabled(),
): number {
  return FACTS_DERIVATION_VERSION * 4 + (taDecisionEnabled ? 2 : 0) + (phoneScreeningEnabled ? 1 : 0);
}

/** The current configuration, read from the environment at the moment of the call. */
export function loadCandidateFactsConfig(): CandidateFactsConfig {
  return {
    mode: parseCandidateListMode(process.env.CANDIDATE_LIST_MODE),
    readRepairMs: parseReadRepairMs(process.env.LIST_READ_REPAIR_MS),
    batchSize: 200,
    readRepairBatchSize: 50,
    leaseSeconds: 120,
    refreshIntervalMs: 2_000,
    driftTickMs: 300_000,
    driftEveryMs: 3_600_000,
    driftRange: 2_000,
    driftTickBudgetMs: 20_000,
    shadowSampleEvery: 10,
  };
}
