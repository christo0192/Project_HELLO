/**
 * M045 S1w: the Ashby sync line, decided from the Ashby health payload, for an API before M045 S1
 * (#554: `reconcileLastSuccessAt`, `reconcileNoProgressRuns`, `reconciliation_not_advancing` only) and
 * after it (the stall and block fields). Every value here is made up.
 */
import { describe, expect, it } from 'vitest';
import {
  ASHBY_SYNC_CODE_MAX,
  ashbySyncCodeWords,
  ashbySyncDelaysIntake,
  ashbySyncLine,
  ashbySyncNeedsAttention,
  ashbySyncState,
} from '../ashbySync';
import type { AshbyMcHealthResponse } from '../../../types';
import { formatDateTime } from '../../../lib/datetime';

const NOW = new Date('2026-12-11T09:00:00.000Z');
const MIN = 60_000;
const ago = (minutes: number) => new Date(NOW.getTime() - minutes * MIN).toISOString();

/** An API before #554. */
const OLD_OK: AshbyMcHealthResponse = {
  ok: true,
  status: 'healthy',
  reasons: [],
  backlogError: false,
  backlog: { reconcileNoProgressRuns: 0, reconcileLastSuccessAt: ago(4) },
  thresholds: { reconcileNoProgressRuns: 3 },
};

/** An API with #554, nothing stalled. */
const NEW_OK: AshbyMcHealthResponse = {
  ...OLD_OK,
  backlog: {
    ...OLD_OK.backlog,
    reconcileBlockedCode: null,
    reconcileBlockedSince: null,
    reconcileNextRetryAt: null,
    reconcileStalledSince: null,
    reconcileStalledReason: null,
    reconcileSyncDegraded: false,
  },
};

const line = (health: AshbyMcHealthResponse | null) => ashbySyncLine(ashbySyncState(health), NOW);

describe('OK', () => {
  it.each([['an older API', OLD_OK], ['an API with #554', NEW_OK]])('says OK with the last success, on %s', (_name, health) => {
    expect(ashbySyncState(health)).toEqual({ kind: 'ok', lastSuccessAt: ago(4) });
    expect(line(health)).toBe('Ashby sync: OK, last success 4 minutes ago');
  });

  it('says so when no sync has completed yet, without claiming a time', () => {
    expect(line({ ...OLD_OK, backlog: { reconcileNoProgressRuns: 0, reconcileLastSuccessAt: null } })).toBe(
      'Ashby sync: OK, no completed sync recorded yet',
    );
  });

  it('is not a state that needs attention', () => {
    expect(ashbySyncNeedsAttention(ashbySyncState(OLD_OK))).toBe(false);
  });
});

describe('not advancing', () => {
  const since = '2026-12-01T05:00:00.000Z';

  it('an older API: the degrade reason, since the last success (the 1 December case)', () => {
    const health = {
      ...OLD_OK,
      status: 'degraded' as const,
      reasons: ['reconciliation_not_advancing'],
      backlog: { reconcileNoProgressRuns: 18_729, reconcileLastSuccessAt: since },
    };
    expect(ashbySyncState(health)).toEqual({ kind: 'not_advancing', since });
    expect(line(health)).toBe(`Ashby sync: not advancing since ${formatDateTime(since)}`);
  });

  it('an older API: the run count alone, at the threshold the payload gives', () => {
    const health = { ...OLD_OK, backlog: { reconcileNoProgressRuns: 3, reconcileLastSuccessAt: since } };
    expect(ashbySyncState(health).kind).toBe('not_advancing');
    expect(ashbySyncState({ ...health, thresholds: { reconcileNoProgressRuns: 5 } }).kind).toBe('ok');
  });

  it('an API with #554: since the stall began, not the last success', () => {
    const stalled = ago(40);
    const health = {
      ...NEW_OK,
      reasons: ['reconciliation_not_advancing'],
      backlog: { ...NEW_OK.backlog, reconcileNoProgressRuns: 4, reconcileLastSuccessAt: since, reconcileStalledReason: 'not_advancing', reconcileStalledSince: stalled },
    };
    expect(ashbySyncState(health)).toEqual({ kind: 'not_advancing', since: stalled });
  });

  it('never claims a time it does not have', () => {
    const health = { ...OLD_OK, reasons: ['reconciliation_not_advancing'], backlog: { reconcileNoProgressRuns: 9, reconcileLastSuccessAt: null } };
    expect(line(health)).toBe('Ashby sync: not advancing, no completed sync recorded');
  });

  it('needs attention', () => {
    expect(ashbySyncNeedsAttention({ kind: 'not_advancing', since })).toBe(true);
  });
});

describe('blocked (an API with #554 only)', () => {
  const blocked = (over: Record<string, unknown> = {}): AshbyMcHealthResponse => ({
    ...NEW_OK,
    status: 'degraded',
    reasons: ['reconciliation_blocked'],
    backlog: {
      ...NEW_OK.backlog,
      reconcileBlockedCode: 'incremental_sync_too_large',
      reconcileBlockedSince: ago(30),
      reconcileNextRetryAt: ago(-16),
      reconcileStalledReason: 'blocked',
      reconcileStalledSince: ago(30),
      reconcileSyncDegraded: true,
      ...over,
    },
  });

  it('says since when, the code, and the next retry', () => {
    expect(ashbySyncState(blocked())).toEqual({ kind: 'blocked', since: ago(30), code: 'incremental_sync_too_large', nextRetryAt: ago(-16) });
    expect(line(blocked())).toBe(
      `Ashby sync: blocked since ${formatDateTime(ago(30))}: Too many changes in Ashby for an incremental sync. Next retry ${formatDateTime(ago(-16))}`,
    );
  });

  it('leaves out the retry it was not given', () => {
    expect(line(blocked({ reconcileNextRetryAt: null }))).toBe(
      `Ashby sync: blocked since ${formatDateTime(ago(30))}: Too many changes in Ashby for an incremental sync`,
    );
  });

  it.each([
    ['sync_token_invalid', 'Ashby rejected the sync token'],
    ['sync_token_expired', 'The Ashby sync token expired'],
    ['next_cursor_expired', 'The Ashby page cursor expired'],
    // A code with no words of its own is humanised, never printed raw.
    ['permission_denied', 'Permission denied'],
  ])('puts %s in words', (code, words) => {
    expect(line(blocked({ reconcileBlockedCode: code, reconcileNextRetryAt: null }))).toBe(
      `Ashby sync: blocked since ${formatDateTime(ago(30))}: ${words}`,
    );
    expect(ashbySyncCodeWords(code)).toBe(words);
  });

  it('bounds the words to 64 characters, whatever the payload carries', () => {
    const long = `x_${'very_long_code_'.repeat(20)}end`;
    const words = ashbySyncCodeWords(long);
    expect(words).toHaveLength(ASHBY_SYNC_CODE_MAX);
    expect(words.endsWith('…')).toBe(true);
    expect(line(blocked({ reconcileBlockedCode: long, reconcileNextRetryAt: null }))).toBe(
      `Ashby sync: blocked since ${formatDateTime(ago(30))}: ${words}`,
    );
  });

  it('wins over the not-advancing count that comes with it', () => {
    expect(ashbySyncState(blocked({ reconcileNoProgressRuns: 12 })).kind).toBe('blocked');
  });

  it('a stall reason of blocked without a code still says not advancing, never OK', () => {
    expect(ashbySyncState(blocked({ reconcileBlockedCode: null })).kind).toBe('not_advancing');
  });
});

describe('halted (an API with #554 only)', () => {
  const halted: AshbyMcHealthResponse = {
    ...NEW_OK,
    status: 'degraded',
    reasons: ['reconciliation_halted'],
    backlog: { ...NEW_OK.backlog, reconcileStalledReason: 'halted', reconcileStalledSince: ago(90), reconcileSyncDegraded: true },
  };

  it('says since when, and that it waits for an operator, with no code', () => {
    expect(ashbySyncState(halted)).toEqual({ kind: 'halted', since: ago(90) });
    expect(line(halted)).toBe(`Ashby sync: halted since ${formatDateTime(ago(90))}, waiting for an operator`);
  });

  it('from the degrade reason alone too', () => {
    expect(ashbySyncState({ ...halted, backlog: { ...NEW_OK.backlog } }).kind).toBe('halted');
  });
});

describe('what the payload cannot say is never OK', () => {
  it.each<[string, AshbyMcHealthResponse | null]>([
    ['no answer', null],
    ['an error answer', { ok: false }],
    ['an unreadable backlog', { ...OLD_OK, status: 'degraded', reasons: ['backlog_unavailable'], backlogError: true, backlog: null }],
    ['no backlog block', { ok: true, status: 'healthy', reasons: [] }],
  ])('%s: could not be read', (_name, health) => {
    expect(ashbySyncState(health)).toEqual({ kind: 'unknown' });
    expect(line(health)).toBe('Ashby sync: status could not be read');
  });

  it('an Ashby runtime that is not switched on: off', () => {
    const idle = { ...OLD_OK, status: 'idle' as const };
    expect(ashbySyncState(idle)).toEqual({ kind: 'off' });
    expect(line(idle)).toBe('Ashby sync: off, the Ashby integration is not switched on');
  });
});

describe('stale and window large (the token rule fix)', () => {
  const stale: AshbyMcHealthResponse = {
    ...NEW_OK,
    status: 'degraded',
    reasons: ['reconciliation_stale'],
    backlog: { ...NEW_OK.backlog, reconcileLastSuccessAt: ago(7 * 60 + 1) },
  };
  const windowLarge: AshbyMcHealthResponse = { ...NEW_OK, status: 'degraded', reasons: ['reconciliation_window_large'] };

  it('stale: no completed sync since the last success, and it needs attention', () => {
    expect(ashbySyncState(stale)).toEqual({ kind: 'stale', lastSuccessAt: ago(7 * 60 + 1) });
    expect(line(stale)).toBe(`Ashby sync: no completed sync since ${formatDateTime(ago(7 * 60 + 1))}`);
    expect(ashbySyncNeedsAttention(ashbySyncState(stale))).toBe(true);
    expect(ashbySyncLine({ kind: 'stale', lastSuccessAt: null }, NOW)).toBe('Ashby sync: no completed sync recorded');
  });

  it('window large: slow, re-reading a large backlog, and it needs attention', () => {
    expect(ashbySyncState(windowLarge)).toEqual({ kind: 'window_large', lastSuccessAt: ago(4) });
    expect(line(windowLarge)).toBe(
      'Ashby sync: slow, each pass re-reads a large backlog of Ashby changes. Last success 4 minutes ago',
    );
    expect(ashbySyncNeedsAttention(ashbySyncState(windowLarge))).toBe(true);
    expect(ashbySyncLine({ kind: 'window_large', lastSuccessAt: null }, NOW)).toBe(
      'Ashby sync: slow, each pass re-reads a large backlog of Ashby changes',
    );
  });

  it('a blocked, halted or not advancing sync wins over both', () => {
    const both = ['reconciliation_stale', 'reconciliation_window_large'];
    expect(ashbySyncState({ ...stale, reasons: [...both, 'reconciliation_halted'] }).kind).toBe('halted');
    expect(ashbySyncState({ ...stale, reasons: [...both, 'reconciliation_not_advancing'] }).kind).toBe('not_advancing');
    expect(ashbySyncState({ ...stale, reasons: both }).kind).toBe('stale');
  });

  it('the staff banner: a real stall delays intake, window large alone does not', () => {
    expect(ashbySyncDelaysIntake(ashbySyncState(stale))).toBe(true);
    expect(ashbySyncDelaysIntake(ashbySyncState(windowLarge))).toBe(false);
    expect(ashbySyncDelaysIntake({ kind: 'blocked', since: null, code: 'sync_token_expired', nextRetryAt: null })).toBe(true);
    expect(ashbySyncDelaysIntake({ kind: 'halted', since: null })).toBe(true);
    expect(ashbySyncDelaysIntake({ kind: 'not_advancing', since: null })).toBe(true);
    for (const kind of ['ok', 'off', 'unknown'] as const) {
      expect(ashbySyncDelaysIntake(kind === 'ok' ? { kind, lastSuccessAt: null } : { kind })).toBe(false);
    }
    // Stale AND window large: stale wins, so the banner shows.
    expect(ashbySyncDelaysIntake(ashbySyncState({ ...stale, reasons: ['reconciliation_stale', 'reconciliation_window_large'] }))).toBe(true);
  });

  it('an older API never sends them: OK stays OK', () => {
    expect(ashbySyncState(OLD_OK).kind).toBe('ok');
    expect(ashbySyncNeedsAttention({ kind: 'ok', lastSuccessAt: null })).toBe(false);
    expect(ashbySyncNeedsAttention({ kind: 'off' })).toBe(false);
    expect(ashbySyncNeedsAttention({ kind: 'unknown' })).toBe(false);
  });
});
