/**
 * M045 S1w: the Ashby sync (the reconcile, the safety net behind Ashby's webhooks) as one line of
 * plain words, decided from the Ashby health payload. Pure: the component only prints what this
 * file decides, so every state is testable without a DOM.
 *
 * WHY. The reconcile failed on every pass from 2026-12-01 to 2026-12-11 and nobody saw it: the API
 * computed `reconciliation_not_advancing` and no page showed it.
 *
 * TWO APIS. M045 S1 (#554) adds `reconcileStalledReason` (`blocked`, `halted`, `not_advancing`),
 * `reconcileStalledSince`, `reconcileBlockedCode` / `Since`, `reconcileNextRetryAt` to the payload's
 * `backlog`, and the reasons `reconciliation_blocked` and `reconciliation_halted`. An older API has
 * only `reconcileLastSuccessAt`, `reconcileNoProgressRuns` and `reconciliation_not_advancing`; the
 * line then says OK or not advancing, from those. Nothing is claimed that the payload does not say:
 * a payload that cannot be read is "could not be read", never OK.
 *
 * Two more reasons (the token rule fix, 2026-12-15), read from `reasons` only, so an older API simply
 * never shows them: `reconciliation_stale` (no completed sync for longer than the loop allows: a dead
 * loop) and `reconciliation_window_large` (every pass re-reads a large window of Ashby changes: the
 * frozen sync token's early warning). Both need attention on Mission Control; only `stale` is an
 * intake delay for the staff banner (`ashbySyncDelaysIntake`).
 */
import { ashbyErrorCodeLabel } from '../../lib/ashby-labels';
import { formatDateTime, formatRelative } from '../../lib/datetime';
import type { AshbyMcHealthResponse } from '../../types';

/** The most of a code's words the line shows, whatever the payload carries. */
export const ASHBY_SYNC_CODE_MAX = 64;

/**
 * A blocked code in words: the shared Ashby labels (a known code's words; any other code
 * humanised), bounded to `ASHBY_SYNC_CODE_MAX` characters.
 */
export function ashbySyncCodeWords(code: string): string {
  const words = ashbyErrorCodeLabel(code) || 'Unknown reason';
  return words.length > ASHBY_SYNC_CODE_MAX ? `${words.slice(0, ASHBY_SYNC_CODE_MAX - 1)}…` : words;
}

/** The API's own threshold for "not advancing" (`DEGRADE_THRESHOLDS.reconcileNoProgressRuns`). */
const NOT_ADVANCING_RUNS = 3;

export type AshbySyncState =
  | { kind: 'ok'; lastSuccessAt: string | null }
  | { kind: 'not_advancing'; since: string | null }
  | { kind: 'blocked'; since: string | null; code: string; nextRetryAt: string | null }
  | { kind: 'halted'; since: string | null }
  /** `reconciliation_stale`: no sync has completed for longer than the loop allows. */
  | { kind: 'stale'; lastSuccessAt: string | null }
  /** `reconciliation_window_large`: each pass re-reads a large window of Ashby changes. */
  | { kind: 'window_large'; lastSuccessAt: string | null }
  /** The API says `idle`: the Ashby runtime is not switched on in its configuration. */
  | { kind: 'off' }
  /** The payload could not describe the sync. */
  | { kind: 'unknown' };

const text = (value: unknown): string | null => (typeof value === 'string' && value.length > 0 ? value : null);

export function ashbySyncState(health: AshbyMcHealthResponse | null | undefined): AshbySyncState {
  if (!health || health.ok !== true) return { kind: 'unknown' };
  if (health.status === 'idle') return { kind: 'off' };
  const backlog = health.backlog;
  if (health.backlogError === true || !backlog) return { kind: 'unknown' };

  const reasons = Array.isArray(health.reasons) ? health.reasons : [];
  const stalledReason = text(backlog.reconcileStalledReason);
  const stalledSince = text(backlog.reconcileStalledSince);
  const lastSuccessAt = text(backlog.reconcileLastSuccessAt);

  const blockedCode = text(backlog.reconcileBlockedCode);
  if (blockedCode) {
    return {
      kind: 'blocked',
      since: text(backlog.reconcileBlockedSince) ?? stalledSince,
      code: blockedCode,
      nextRetryAt: text(backlog.reconcileNextRetryAt),
    };
  }
  if (stalledReason === 'halted' || reasons.includes('reconciliation_halted')) {
    return { kind: 'halted', since: stalledSince };
  }
  const runs = typeof backlog.reconcileNoProgressRuns === 'number' ? backlog.reconcileNoProgressRuns : 0;
  const threshold = health.thresholds?.reconcileNoProgressRuns ?? NOT_ADVANCING_RUNS;
  if (
    stalledReason === 'not_advancing' ||
    stalledReason === 'blocked' ||
    reasons.includes('reconciliation_not_advancing') ||
    reasons.includes('reconciliation_blocked') ||
    runs >= threshold
  ) {
    // An older API has no stall instant: the sync has not advanced since its last success.
    return { kind: 'not_advancing', since: stalledSince ?? lastSuccessAt };
  }
  if (reasons.includes('reconciliation_stale')) return { kind: 'stale', lastSuccessAt };
  if (reasons.includes('reconciliation_window_large')) return { kind: 'window_large', lastSuccessAt };
  return { kind: 'ok', lastSuccessAt };
}

/** Whether the line needs someone's attention (drawn in the warning tone). */
export function ashbySyncNeedsAttention(state: AshbySyncState): boolean {
  return (
    state.kind === 'not_advancing' ||
    state.kind === 'blocked' ||
    state.kind === 'halted' ||
    state.kind === 'stale' ||
    state.kind === 'window_large'
  );
}

/**
 * Whether candidates added in Ashby are really waiting (the staff banner on Dashboard and Candidates):
 * the sync is blocked, halted, not advancing or stale. `window_large` is left out on purpose: a pass
 * that re-reads a large window still imports everything it reads, so it is an engineering early
 * warning for Mission Control's line, not an intake delay.
 */
export function ashbySyncDelaysIntake(state: AshbySyncState): boolean {
  return ashbySyncNeedsAttention(state) && state.kind !== 'window_large';
}

/** The line, in plain words. The Ashby code's words are shown for `blocked` only. */
export function ashbySyncLine(state: AshbySyncState, now: Date = new Date()): string {
  switch (state.kind) {
    case 'ok':
      return state.lastSuccessAt
        ? `Ashby sync: OK, last success ${formatRelative(state.lastSuccessAt, now)}`
        : 'Ashby sync: OK, no completed sync recorded yet';
    case 'not_advancing':
      return state.since
        ? `Ashby sync: not advancing since ${formatDateTime(state.since)}`
        : 'Ashby sync: not advancing, no completed sync recorded';
    case 'blocked': {
      const since = state.since ? ` since ${formatDateTime(state.since)}` : '';
      const retry = state.nextRetryAt ? `. Next retry ${formatDateTime(state.nextRetryAt)}` : '';
      return `Ashby sync: blocked${since}: ${ashbySyncCodeWords(state.code)}${retry}`;
    }
    case 'halted':
      return state.since
        ? `Ashby sync: halted since ${formatDateTime(state.since)}, waiting for an operator`
        : 'Ashby sync: halted, waiting for an operator';
    case 'stale':
      return state.lastSuccessAt
        ? `Ashby sync: no completed sync since ${formatDateTime(state.lastSuccessAt)}`
        : 'Ashby sync: no completed sync recorded';
    case 'window_large':
      return state.lastSuccessAt
        ? `Ashby sync: slow, each pass re-reads a large backlog of Ashby changes. Last success ${formatRelative(state.lastSuccessAt, now)}`
        : 'Ashby sync: slow, each pass re-reads a large backlog of Ashby changes';
    case 'off':
      return 'Ashby sync: off, the Ashby integration is not switched on';
    case 'unknown':
      return 'Ashby sync: status could not be read';
  }
}
