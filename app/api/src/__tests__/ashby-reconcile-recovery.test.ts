/**
 * M045 S1: the Ashby reconcile recovers from a refused `application.list` call.
 *
 * From 2026-12-01 Ashby answered the first list call of every pass with HTTP 200
 * and `success: false`, the pass rethrew, and the safety net for lost webhooks
 * was down for ten days. These tests drive `runReconciliation` against in-memory
 * fakes that behave like the 0030-0034 RPCs and the M045 S1 migration:
 *
 *   1  token codes on an incremental pass request ONE full resync and stop
 *      `token_rejected` (no throw, no anchor, no advance); the next pass is full
 *   2  a token code again inside 6 hours blocks instead of looping
 *   3  any other refusal blocks with back-off 2, 4, 8, 16, 32, 60, 60 minutes, no
 *      Ashby call before the retry time, one unblock write on success
 *   4  cursor codes on a resumed page drop the anchor (M1) and restart at page 1
 *   6  a page with more admitted rows than one pass's budget drains over passes
 *      with the receipt lookup, and never anchors without it (the livelock)
 *   7  rows already handled cost no history read and no receipt call
 *   8  probe_first: an idle pass is one Ashby call and one read, no write
 *   9  legacy with no codes involved is today's exact call sequence
 *  10  stall episodes: one entry and one exit per episode (health in its own file)
 *  +   the recovery sweep's enqueue ceiling halts for an operator
 *
 * Zero network, zero DB. Made-up ids only.
 */
import { describe, it, expect } from 'vitest';
import {
  runReconciliation,
  classifyListFailure,
  DEFAULT_CHECKPOINT_KEY,
  HALT_RECOVERY_BUDGET,
  type ReconcileEpisode,
  type ReconcileDeps,
} from '../integrations/ashby/reconciliation.js';
import { AshbyError } from '../integrations/ashby/errors.js';
import { evaluateDegradation, readBacklog } from '../integrations/ashby/runtime-health.js';
import type {
  CheckpointStore,
  ReceiptStore,
  ReceiptState,
  SyncCheckpoint,
} from '../integrations/ashby/ports.js';
import type { ApplicationListParams, OpaqueRecord } from '../integrations/ashby/types.js';

// ── Clock ───────────────────────────────────────────────────────────────────

const T0 = Date.parse('2026-12-11T10:00:00.000Z');
const MIN = 60_000;
const HOUR = 60 * MIN;

function clock(start = T0) {
  let now = start;
  return {
    nowMs: () => now,
    iso: (offset = 0) => new Date(now + offset).toISOString(),
    advance: (ms: number) => { now += ms; },
    set: (ms: number) => { now = ms; },
  };
}
type Clock = ReturnType<typeof clock>;

// ── A checkpoint store that behaves like the RPCs ──────────────────────────

const WRITES = new Set([
  'beginRun', 'endRun', 'advance', 'requireFullResync', 'saveResyncCursor', 'haltSweep',
  'requestTokenResync', 'block', 'unblock', 'setStall', 'reserveRecoveryEnqueue', 'endRecovery',
]);

/** Default hard cap the tests use unless they set one. */
const CAP = 100;

function checkpointStore(c: Clock, initial: Partial<SyncCheckpoint> = {}) {
  const state: SyncCheckpoint & {
    blockedAttempts: number; stalledCode?: string | null; recoveryReason?: string | null;
  } = {
    syncToken: 'fixture-token-1',
    status: 'idle',
    tokenIssuedAt: c.iso(-HOUR),
    lastSuccessAt: c.iso(-HOUR),
    resyncEpoch: 1,
    resyncCursor: null,
    resyncCursorEpoch: null,
    resyncCursorAt: null,
    sweepMode: null,
    resyncPagesDone: 0,
    resyncItemsDone: 0,
    sweepRestarts: 0,
    sweepEnqueued: 0,
    sweepHaltedAt: null,
    sweepHaltReason: null,
    fullResyncReason: null,
    noProgressRuns: 0,
    blockedCode: null,
    blockedSince: null,
    nextRetryAt: null,
    tokenResyncAt: null,
    stalledSince: null,
    stalledReason: null,
    blockedAttempts: 0,
    recoveryStartedAt: null,
    recoveryEnqueued: 0,
    recoveryReason: null,
    ...initial,
  };
  /** Units ever reserved in recovery: what the hard cap actually bounds. */
  let reservedTotal = 0;
  let lease: string | null = null;
  const calls: string[] = [];
  const audits: Array<{ stage: string; reason?: string | null; code?: string | null }> = [];

  const forceResync = (reason: string) => {
    state.syncToken = null;
    state.tokenIssuedAt = null;
    state.status = 'full_resync_required';
    state.fullResyncReason = reason;
    state.resyncEpoch = (state.resyncEpoch ?? 0) + 1;
    state.resyncCursor = null;
    state.resyncCursorEpoch = null;
    state.resyncCursorAt = null;
    state.sweepMode = null;
    state.sweepRestarts = 0;
    state.sweepEnqueued = 0;
    state.sweepHaltedAt = null;
    state.sweepHaltReason = null;
    state.resyncPagesDone = 0;
    state.resyncItemsDone = 0;
  };

  const store: Required<CheckpointStore> = {
    async get() { calls.push('get'); return { ...state }; },
    async advance(input) {
      calls.push('advance');
      if (input.owner && lease !== input.owner) throw new Error('ashby_checkpoint_advance_refused');
      state.syncToken = input.syncToken;
      state.tokenIssuedAt = input.syncToken ? c.iso() : null;
      state.lastSuccessAt = c.iso();
      state.pagesLastRun = input.pages;
      if (input.resyncEpoch === state.resyncEpoch) { state.status = 'idle'; state.fullResyncReason = null; }
      state.noProgressRuns = 0;
      state.resyncCursor = null;
      state.sweepEnqueued = 0;
      state.sweepMode = null;
      lease = null;
    },
    async requireFullResync(_key, reason) { calls.push(`requireFullResync:${reason}`); forceResync(reason); },
    async saveResyncCursor(input) {
      calls.push('saveResyncCursor');
      if (lease !== input.owner) return { status: 'not_owned' };
      if ((input.resyncEpoch ?? null) !== (state.resyncEpoch ?? null)) return { status: 'epoch_moved' };
      state.resyncCursor = input.cursor;
      state.resyncCursorEpoch = state.resyncEpoch ?? null;
      state.resyncCursorAt = c.iso();
      state.sweepMode = input.mode;
      state.resyncPagesDone = input.pagesDone;
      state.resyncItemsDone = input.itemsDone;
      state.sweepEnqueued = input.first ? (input.enqueued ?? 0) : Math.max(state.sweepEnqueued ?? 0, input.enqueued ?? 0);
      return { status: 'ok' };
    },
    async haltSweep(input) {
      calls.push(`haltSweep:${input.reason}`);
      state.sweepHaltedAt = state.sweepHaltedAt ?? c.iso();
      state.sweepHaltReason = state.sweepHaltReason ?? input.reason;
      state.resyncCursor = null;
      return { status: 'ok' };
    },
    async beginRun({ owner }) {
      calls.push('beginRun');
      if (lease !== null) return { status: 'locked', noProgressRuns: state.noProgressRuns ?? 0 };
      lease = owner;
      return { status: 'ok', checkpoint: { ...state }, noProgressRuns: state.noProgressRuns ?? 0 };
    },
    async endRun({ owner, advanced }) {
      calls.push('endRun');
      if (lease !== owner) return { status: 'not_owned', noProgressRuns: 0 };
      lease = null;
      state.noProgressRuns = advanced ? 0 : (state.noProgressRuns ?? 0) + 1;
      return { status: 'ok', noProgressRuns: state.noProgressRuns };
    },
    async requestTokenResync({ code, windowSeconds }) {
      calls.push(`requestTokenResync:${code}`);
      const last = state.tokenResyncAt ? Date.parse(state.tokenResyncAt) : NaN;
      if (Number.isFinite(last) && c.nowMs() - last < windowSeconds * 1000) return { status: 'suppressed' };
      state.tokenResyncAt = c.iso();
      if (!state.recoveryStartedAt) { state.recoveryStartedAt = c.iso(); state.recoveryReason = code; state.recoveryEnqueued = 0; }
      forceResync(code);
      return { status: 'requested' };
    },
    async block({ code }) {
      calls.push(`block:${code}`);
      const entered = state.blockedCode === null || state.blockedCode === undefined;
      state.blockedAttempts = entered ? 1 : state.blockedAttempts + 1;
      const minutes = state.blockedAttempts >= 6 ? 60 : 2 ** state.blockedAttempts;
      state.blockedCode = code;
      if (entered) state.blockedSince = c.iso();
      state.nextRetryAt = c.iso(minutes * MIN);
      return { status: entered ? 'entered' : 'retry_scheduled', attempts: state.blockedAttempts, nextRetryAt: state.nextRetryAt };
    },
    async unblock() {
      calls.push('unblock');
      if (!state.blockedCode) return { status: 'not_blocked' };
      state.blockedCode = null; state.blockedSince = null; state.nextRetryAt = null; state.blockedAttempts = 0;
      return { status: 'cleared' };
    },
    async setStall({ stalled, reason, code }) {
      calls.push(`setStall:${stalled}`);
      if (stalled) {
        if (state.stalledSince && state.stalledReason === reason) return { status: 'unchanged' };
        if (state.stalledSince) {
          audits.push({ stage: 'stall_changed', reason, code });
          state.stalledReason = reason ?? null; state.stalledCode = code ?? null;
          return { status: 'changed' };
        }
        state.stalledSince = c.iso(); state.stalledReason = reason ?? null; state.stalledCode = code ?? null;
        audits.push({ stage: 'stalled', reason, code });
        return { status: 'entered' };
      }
      if (!state.stalledSince) return { status: 'unchanged' };
      audits.push({ stage: 'recovered', reason: state.stalledReason });
      state.stalledSince = null; state.stalledReason = null; state.stalledCode = null;
      return { status: 'cleared' };
    },
    // Mirrors reserve_ashby_recovery_enqueue / end_ashby_recovery.
    async reserveRecoveryEnqueue({ cap, startReason, units }) {
      calls.push('reserveRecoveryEnqueue');
      const n = units === 0 ? 0 : 1;
      if (state.fullResyncReason === 'operator_reviewed') {
        if (state.recoveryStartedAt) {
          state.recoveryStartedAt = null; state.recoveryReason = null; state.recoveryEnqueued = 0;
          return { status: 'operator_cleared', recoveryEnqueued: 0 };
        }
        return { status: 'not_in_recovery', recoveryEnqueued: 0 };
      }
      if (!state.recoveryStartedAt) {
        if (!startReason) return { status: 'not_in_recovery', recoveryEnqueued: 0 };
        state.recoveryStartedAt = c.iso(); state.recoveryReason = startReason; state.recoveryEnqueued = 0;
        if (n === 0) return { status: 'opened', recoveryEnqueued: 0 };
      }
      if ((state.recoveryEnqueued ?? 0) >= cap) return { status: 'exhausted', recoveryEnqueued: state.recoveryEnqueued ?? 0 };
      if (n === 0) return { status: 'open', recoveryEnqueued: state.recoveryEnqueued ?? 0 };
      state.recoveryEnqueued = (state.recoveryEnqueued ?? 0) + 1;
      reservedTotal += 1;
      return { status: 'reserved', recoveryEnqueued: state.recoveryEnqueued };
    },
    async endRecovery() {
      calls.push('endRecovery');
      if (!state.recoveryStartedAt) return { status: 'not_in_recovery' };
      state.recoveryStartedAt = null; state.recoveryReason = null; state.recoveryEnqueued = 0;
      return { status: 'cleared' };
    },
  };
  return {
    store, state, calls, audits,
    writes: () => calls.filter((x) => WRITES.has(x.split(':')[0]!)),
    count: (prefix: string) => calls.filter((x) => x === prefix || x.startsWith(`${prefix}:`)).length,
    reset: () => { calls.length = 0; },
    heldBy: () => lease,
    reservedTotal: () => reservedTotal,
  };
}

// ── Receipts: a fake that applies 0030's re-drive rule ─────────────────────

const TERMINAL = new Set(['processed', 'ignored', 'failed']);

function receiptDb(opts: { lookup?: boolean } = {}) {
  const receipts = new Map<string, string>();
  const live = new Set<string>();
  const calls: string[] = [];
  const recorded: string[] = [];
  let enqueuedTotal = 0;
  const store: ReceiptStore = {
    async record(input) {
      calls.push('record');
      recorded.push(input.webhookActionId);
      const existed = receipts.has(input.webhookActionId);
      if (!existed) receipts.set(input.webhookActionId, 'received');
      const status = receipts.get(input.webhookActionId)!;
      let enqueued = false;
      if (input.enqueue && !TERMINAL.has(status) && !live.has(input.enqueue.dedupKey)) {
        live.add(input.enqueue.dedupKey);
        enqueued = true;
        enqueuedTotal += 1;
      }
      return { status: existed ? 'duplicate' : 'inserted', id: `r-${input.webhookActionId}`, enqueued, workPending: true };
    },
  };
  if (opts.lookup !== false) {
    store.states = async (input) => {
      calls.push('states');
      const out = new Map<string, ReceiptState>();
      for (const item of input.items) {
        out.set(item.webhookActionId, { status: receipts.get(item.webhookActionId) ?? null, liveJob: live.has(item.dedupKey) });
      }
      return out;
    };
  }
  return { store, receipts, live, calls, recorded, enqueued: () => enqueuedTotal };
}

const dedupOf = (app: string) => `stage:${app}:stage_ai`;
const jobKeyOf = (app: string) => `ashby:signal:candidateStageChange:${dedupOf(app)}`;

// ── Lister ─────────────────────────────────────────────────────────────────

function row(app: string, job = 'job_1', stage = 'stage_ai'): OpaqueRecord {
  return { id: app, job: { id: job }, currentInterviewStage: { id: stage } } as OpaqueRecord;
}

type Step = OpaqueRecord[][] | Error;

/**
 * Scripted provider. Each CALL to the lister consumes nothing; each step is a
 * whole provider state: an Error (every call throws it) or the pages a sweep
 * sees (page index from the cursor `cN`).
 */
function provider(step: Step, token = 'fixture-token-new') {
  const calls: ApplicationListParams[] = [];
  let current: Step = step;
  return {
    calls,
    set: (s: Step) => { current = s; },
    client: {
      applicationList: async (params: ApplicationListParams = {}) => {
        calls.push({ cursor: params.cursor, syncToken: params.syncToken, limit: params.limit });
        if (current instanceof Error) throw current;
        const pages = current;
        const idx = params.cursor ? Number(params.cursor.slice(1)) : 0;
        const more = idx < pages.length - 1;
        return {
          results: pages[idx] ?? [],
          moreDataAvailable: more,
          moreDataAvailablePresent: true,
          nextCursor: more ? `c${idx + 1}` : undefined,
          syncToken: more ? undefined : token,
        } as never;
      },
    },
  };
}

function refused(code: string | null): AshbyError {
  return new AshbyError('logical_failure', {
    operation: 'application.list', httpStatus: 200, retriable: false,
    endpointCodes: code ? [code] : [],
  });
}

const mappings = {
  calls: 0,
  async listEnabled() {
    this.calls += 1;
    return {
      rows: [{ externalJobId: 'job_1', aiScreeningStageId: 'stage_ai', activationAt: '2000-01-01T00:00:00.000Z' }],
      truncated: false,
    };
  },
};

function deps(
  c: Clock,
  cp: ReturnType<typeof checkpointStore>,
  p: { client: ReconcileDeps['client'] },
  r: ReturnType<typeof receiptDb>,
  extra: Partial<ReconcileDeps> = {},
): ReconcileDeps {
  return {
    client: p.client,
    checkpoints: cp.store,
    receipts: r.store,
    mappings,
    // Fence waived unless a test is about it.
    admitByHistory: async () => 'admit' as const,
    nowMs: c.nowMs,
    owner: 'fixture-runner',
    ...extra,
  };
}

const pagesOf = (n: number, perPage: number, prefix = 'app') =>
  Array.from({ length: n }, (_, p) => Array.from({ length: perPage }, (_, i) => row(`${prefix}_${p}_${i}`)));

// ═══════════════════════════════════════════════════════════════════════════

describe('classifyListFailure', () => {
  it('sorts token, cursor, other refusals and transient failures', () => {
    expect(classifyListFailure(refused('incremental_sync_too_large'))).toEqual({ kind: 'token', code: 'incremental_sync_too_large' });
    expect(classifyListFailure(refused('next_cursor_expired'))).toEqual({ kind: 'cursor', code: 'next_cursor_expired' });
    expect(classifyListFailure(refused('missing_endpoint_permission'))).toEqual({ kind: 'block', code: 'missing_endpoint_permission' });
    expect(classifyListFailure(refused(null))).toEqual({ kind: 'block', code: 'logical_failure' });
    expect(classifyListFailure(new AshbyError('http_client_error', { httpStatus: 403, retriable: false })))
      .toEqual({ kind: 'block', code: 'http_403' });
    for (const transient of [
      new AshbyError('http_server_error', { httpStatus: 503, retriable: true }),
      new AshbyError('rate_limited', { httpStatus: 429, retriable: true }),
      new AshbyError('timeout', { retriable: true }),
      new AshbyError('retry_exhausted', { retriable: false }),
      new Error('provider_down'),
    ]) {
      expect(classifyListFailure(transient)).toEqual({ kind: 'transient' });
    }
  });
});

describe('1. token codes recover the documented way', () => {
  it.each(['sync_token_expired', 'sync_token_invalid', 'incremental_sync_too_large'])('%s on page 1', async (code) => {
    const c = clock();
    const cp = checkpointStore(c, { noProgressRuns: 18_729 });
    const p = provider(refused(code));
    const r = receiptDb();

    const first = await runReconciliation(deps(c, cp, p, r));
    expect(first.stop).toBe('token_rejected');
    expect(first.tokenRejected).toBe(code);
    expect(first.mode).toBe('incremental');
    expect(first.advanced).toBe(false);
    expect(cp.count('requestTokenResync')).toBe(1);
    expect(cp.calls).toContain(`requestTokenResync:${code}`);
    expect(cp.count('advance')).toBe(0);
    expect(cp.count('saveResyncCursor')).toBe(0);
    expect(cp.state.status).toBe('full_resync_required');
    expect(cp.state.fullResyncReason).toBe(code);
    expect(cp.state.syncToken).toBeNull();
    expect(cp.heldBy()).toBeNull();
    expect(p.calls).toHaveLength(1);
    expect(p.calls[0]!.syncToken).toBe('fixture-token-1');

    // The next pass is a FULL sweep: no token sent.
    p.set(pagesOf(2, 3));
    c.advance(MIN);
    const second = await runReconciliation(deps(c, cp, p, r));
    expect(second.mode).toBe('full');
    expect(p.calls[1]!.syncToken).toBeUndefined();
    expect(p.calls[1]!.cursor).toBeUndefined();
    expect(second.stop).toBe('drained');
    expect(cp.state.syncToken).toBe('fixture-token-new');
    expect(cp.state.status).toBe('idle');
  });

  it('a token code on a request that carried no token is a provider fault: blocked, not a resync', async () => {
    const c = clock();
    const cp = checkpointStore(c, { syncToken: null, tokenIssuedAt: null });
    const p = provider(refused('sync_token_invalid'));
    const r = await runReconciliation(deps(c, cp, p, receiptDb()));
    expect(r.stop).toBe('blocked');
    expect(cp.count('requestTokenResync')).toBe(0);
    expect(cp.count('requireFullResync')).toBe(0);
    expect(cp.state.blockedCode).toBe('sync_token_invalid');
  });
});

describe('2. the loop guard', () => {
  it('a token code again within 6 hours blocks; after 6 hours it may resync again', async () => {
    const c = clock();
    const cp = checkpointStore(c);
    const p = provider(refused('incremental_sync_too_large'));
    const r = receiptDb();

    expect((await runReconciliation(deps(c, cp, p, r))).stop).toBe('token_rejected');
    // The full sweep drains and installs a fresh token.
    p.set(pagesOf(1, 2));
    c.advance(MIN);
    expect((await runReconciliation(deps(c, cp, p, r))).stop).toBe('drained');
    expect(cp.state.syncToken).toBe('fixture-token-new');

    // Refused again 1 hour later: no second resync, the stream blocks.
    p.set(refused('incremental_sync_too_large'));
    c.advance(HOUR);
    const again = await runReconciliation(deps(c, cp, p, r));
    expect(again.stop).toBe('blocked');
    expect(again.blocked).toMatchObject({ code: 'incremental_sync_too_large', status: 'entered' });
    expect(cp.count('requestTokenResync')).toBe(1);
    expect(cp.state.syncToken).toBe('fixture-token-new');

    // After the window (and the block's retry time) the documented recovery is allowed again.
    c.advance(6 * HOUR);
    const later = await runReconciliation(deps(c, cp, p, r));
    expect(later.stop).toBe('token_rejected');
    expect(cp.count('requestTokenResync')).toBe(2);
  });

  it('the store refusing inside the window (a second runner raced it) also blocks', async () => {
    const c = clock();
    // The checkpoint read says no recent resync, but the store's own guard says otherwise.
    const cp = checkpointStore(c);
    cp.store.requestTokenResync = async () => { cp.calls.push('requestTokenResync:raced'); return { status: 'suppressed' }; };
    const r = await runReconciliation(deps(c, cp, provider(refused('sync_token_expired')), receiptDb()));
    expect(r.stop).toBe('blocked');
    expect(cp.state.blockedCode).toBe('sync_token_expired');
  });
});

describe('3. any other refusal blocks with back-off', () => {
  it('blocks, waits without calling Ashby, backs off 2-4-8-16-32-60-60, and one success unblocks', async () => {
    const c = clock();
    const cp = checkpointStore(c);
    const p = provider(refused('missing_endpoint_permission'));
    const r = receiptDb();

    const first = await runReconciliation(deps(c, cp, p, r));
    expect(first.stop).toBe('blocked');
    expect(first.blocked).toEqual({ code: 'missing_endpoint_permission', status: 'entered', nextRetryAt: c.iso(2 * MIN) });
    expect(p.calls).toHaveLength(1);

    // Before the retry time: no Ashby call at all, in either mode.
    c.advance(MIN);
    const waiting = await runReconciliation(deps(c, cp, p, r));
    expect(waiting.stop).toBe('blocked');
    expect(waiting.blocked?.status).toBe('waiting');
    const probeWaiting = await runReconciliation(deps(c, cp, p, r, { mode: 'probe_first' }));
    expect(probeWaiting.stop).toBe('blocked');
    expect(p.calls).toHaveLength(1);

    // Each retry that fails again pushes the next one out.
    const delays: number[] = [];
    let last = Date.parse(cp.state.nextRetryAt!);
    for (let i = 0; i < 6; i += 1) {
      c.set(last);
      const retry = await runReconciliation(deps(c, cp, p, r));
      expect(retry.blocked?.status).toBe('retry_scheduled');
      const next = Date.parse(cp.state.nextRetryAt!);
      delays.push((next - last) / MIN);
      last = next;
    }
    expect([2, ...delays]).toEqual([2, 4, 8, 16, 32, 60, 60]);
    expect(p.calls).toHaveLength(7);
    expect(cp.state.blockedSince).toBe(new Date(T0).toISOString());

    // Ashby answers again: exactly one unblock write, and the pass proceeds.
    c.set(last);
    p.set(pagesOf(1, 2));
    const ok = await runReconciliation(deps(c, cp, p, r));
    expect(ok.stop).toBe('drained');
    expect(ok.unblocked).toBe(true);
    expect(cp.count('unblock')).toBe(1);
    expect(cp.state.blockedCode).toBeNull();
    c.advance(MIN);
    await runReconciliation(deps(c, cp, p, r));
    expect(cp.count('unblock')).toBe(1);
  });

  it('a permanent 4xx blocks too; a transient failure still throws, as before', async () => {
    const c = clock();
    const cp = checkpointStore(c);
    const forbidden = new AshbyError('http_client_error', {
      operation: 'application.list', httpStatus: 403, retriable: false, endpointCodes: ['missing_endpoint_permission'],
    });
    expect((await runReconciliation(deps(c, cp, provider(forbidden), receiptDb()))).stop).toBe('blocked');

    const cp2 = checkpointStore(c);
    const busy = new AshbyError('http_server_error', { operation: 'application.list', httpStatus: 503, retriable: true });
    await expect(runReconciliation(deps(c, cp2, provider(busy), receiptDb()))).rejects.toBe(busy);
    expect(cp2.count('block')).toBe(0);
    expect(cp2.heldBy()).toBeNull();
  });
});

describe('4. cursor codes on a resumed page (M1)', () => {
  it.each(['cursor_invalid', 'invalid_next_cursor', 'next_cursor_expired'])('%s drops the anchor; the next pass restarts at page 1', async (code) => {
    const c = clock();
    const cp = checkpointStore(c, {
      syncToken: null, tokenIssuedAt: null, status: 'full_resync_required', fullResyncReason: 'fixture',
      resyncEpoch: 4, resyncCursor: 'c7', resyncCursorEpoch: 4, resyncCursorAt: c.iso(-MIN), sweepMode: 'full',
      resyncPagesDone: 7,
    });
    const p = provider(refused(code));
    await expect(runReconciliation(deps(c, cp, p, receiptDb()))).rejects.toBeInstanceOf(AshbyError);
    expect(p.calls[0]!.cursor).toBe('c7');
    expect(cp.calls).toContain('requireFullResync:resume_cursor_rejected');
    expect(cp.state.resyncCursor).toBeNull();
    expect(cp.count('block')).toBe(0);

    p.set(pagesOf(2, 1));
    c.advance(MIN);
    const next = await runReconciliation(deps(c, cp, p, receiptDb()));
    expect(p.calls[1]!.cursor).toBeUndefined();
    expect(next.stop).toBe('drained');
  });
});

describe('6. a page larger than one pass budget (the livelock)', () => {
  /** Every history read costs 100 ms of the fake clock; the pass budget is 1 s. */
  function slowFence(c: Clock) {
    const seen: string[] = [];
    return {
      seen,
      admit: async (input: { applicationId: string; deadlineAt: number }) => {
        seen.push(input.applicationId);
        c.advance(100);
        if (c.nowMs() >= input.deadlineAt) throw new Error('ashby_history_deadline');
        return 'admit' as const;
      },
    };
  }
  const page = [Array.from({ length: 20 }, (_, i) => row(`app_live_${i}`))];

  it('without the receipt lookup (pre-S1 behaviour) the page never anchors and never drains', async () => {
    const c = clock();
    const cp = checkpointStore(c);
    const r = receiptDb({ lookup: false });
    const fence = slowFence(c);
    for (let pass = 0; pass < 5; pass += 1) {
      const res = await runReconciliation(deps(c, cp, provider(page), r, {
        admitByHistory: fence.admit, caps: { deadlineMs: 1_000 },
      }));
      expect(res.stop).toBe('history_unavailable');
      c.advance(MIN);
    }
    expect(cp.count('advance')).toBe(0);
    // It re-reads the same first rows every pass.
    expect(fence.seen.filter((a) => a === 'app_live_0')).toHaveLength(5);
  });

  it('with the lookup, consecutive passes finish the page and drain', async () => {
    const c = clock();
    const cp = checkpointStore(c);
    const r = receiptDb();
    const fence = slowFence(c);
    const stops: string[] = [];
    for (let pass = 0; pass < 5 && !stops.includes('drained'); pass += 1) {
      const res = await runReconciliation(deps(c, cp, provider(page), r, {
        admitByHistory: fence.admit, caps: { deadlineMs: 1_000 },
      }));
      stops.push(res.stop);
      c.advance(MIN);
    }
    expect(stops).toEqual(['history_unavailable', 'history_unavailable', 'drained']);
    expect(cp.count('advance')).toBe(1);
    // Every application was recorded exactly once and read through the fence at most twice.
    expect(new Set(r.recorded).size).toBe(20);
    expect(r.recorded).toHaveLength(20);
    expect(fence.seen.filter((a) => a === 'app_live_0')).toHaveLength(1);
  });

  it('a row that runs out of its OWN budget is left for the next pass while the page goes on', async () => {
    const c = clock();
    const cp = checkpointStore(c);
    const r = receiptDb();
    let slowCalls = 0;
    const admit = async (input: { applicationId: string; deadlineAt: number }) => {
      if (input.applicationId === 'app_slow' && slowCalls++ === 0) {
        c.advance(300);
        if (c.nowMs() >= input.deadlineAt) throw new Error('ashby_history_deadline');
      }
      return 'admit' as const;
    };
    const rows = [[row('app_slow'), row('app_a'), row('app_b')]];
    const first = await runReconciliation(deps(c, cp, provider(rows), r, {
      admitByHistory: admit, caps: { historyRowMs: 200 },
    }));
    expect(first.stop).toBe('history_unavailable');
    expect(first.skipped.historyUnavailable).toBe(1);
    expect(r.recorded).toEqual([dedupOf('app_a'), dedupOf('app_b')]);
    expect(cp.count('advance')).toBe(0);

    c.advance(MIN);
    const second = await runReconciliation(deps(c, cp, provider(rows), r, {
      admitByHistory: admit, caps: { historyRowMs: 200 },
    }));
    expect(second.stop).toBe('drained');
    expect(second.alreadyHandled).toBe(2);
    expect(r.recorded).toEqual([dedupOf('app_a'), dedupOf('app_b'), dedupOf('app_slow')]);
  });
});

describe('7. rows already handled', () => {
  it('a terminal receipt or a live job costs no history read and no receipt call; received without a job is re-driven', async () => {
    const c = clock();
    const cp = checkpointStore(c);
    const r = receiptDb();
    r.receipts.set(dedupOf('app_done'), 'processed');
    r.receipts.set(dedupOf('app_queued'), 'received');
    r.live.add(jobKeyOf('app_queued'));
    r.receipts.set(dedupOf('app_conditional'), 'received');
    // app_live_no_receipt: a live job but no receipt yet: never "handled" (record still writes the receipt).
    r.live.add(jobKeyOf('app_live_no_receipt'));
    const fenced: string[] = [];
    const res = await runReconciliation(deps(c, cp, provider([[
      row('app_done'), row('app_queued'), row('app_conditional'), row('app_new'), row('app_live_no_receipt'),
    ]]), r, {
      admitByHistory: async (input) => { fenced.push(input.applicationId); return 'admit'; },
    }));
    expect(res.stop).toBe('drained');
    expect(fenced).toEqual(['app_conditional', 'app_new', 'app_live_no_receipt']);
    expect(r.recorded).toEqual([dedupOf('app_conditional'), dedupOf('app_new'), dedupOf('app_live_no_receipt')]);
    expect(res.alreadyHandled).toBe(2);
    expect(res.admitted).toBe(5);
    expect(res.enqueued).toBe(2); // the conditional one re-driven, the new one enqueued
    expect(res.recovered).toBe(2);
    expect(res.duplicates).toBe(3);
    expect(r.calls.filter((x) => x === 'states')).toHaveLength(1);
  });

  it('a failed lookup changes nothing: every row goes through the fence and record, as before', async () => {
    const c = clock();
    const cp = checkpointStore(c);
    const r = receiptDb();
    r.receipts.set(dedupOf('app_done'), 'processed');
    r.store.states = async () => { throw new Error('ashby_receipt_states_error'); };
    const fenced: string[] = [];
    const res = await runReconciliation(deps(c, cp, provider([[row('app_done'), row('app_new')]]), r, {
      admitByHistory: async (input) => { fenced.push(input.applicationId); return 'admit'; },
    }));
    expect(res.stop).toBe('drained');
    expect(fenced).toEqual(['app_done', 'app_new']);
    expect(res.alreadyHandled).toBe(0);
  });
});

describe('8. probe_first', () => {
  it('an idle pass is one Ashby call and one checkpoint read: no lease, no write', async () => {
    const c = clock();
    const cp = checkpointStore(c);
    const p = provider([[]]);
    const before = mappings.calls;
    const res = await runReconciliation(deps(c, cp, p, receiptDb(), { mode: 'probe_first' }));
    expect(res.stop).toBe('idle');
    expect(p.calls).toHaveLength(1);
    expect(p.calls[0]!.syncToken).toBe('fixture-token-1');
    expect(cp.calls).toEqual(['get']);
    expect(cp.writes()).toEqual([]);
    expect(mappings.calls).toBe(before);
  });

  it('rows that nothing admits are still idle (one mappings read, no write)', async () => {
    const c = clock();
    const cp = checkpointStore(c);
    const p = provider([[row('app_x', 'job_unmapped'), row('app_y', 'job_1', 'stage_other')]]);
    const res = await runReconciliation(deps(c, cp, p, receiptDb(), { mode: 'probe_first' }));
    expect(res.stop).toBe('idle');
    expect(res.skipped.noEnabledMapping).toBe(1);
    expect(res.skipped.stageNotAi).toBe(1);
    expect(cp.calls).toEqual(['get']);
  });

  it('an old token takes one lease and installs a fresh token with one advance', async () => {
    const c = clock();
    const cp = checkpointStore(c, { tokenIssuedAt: c.iso(-7 * HOUR) });
    const p = provider([[]], 'fixture-token-fresh');
    const res = await runReconciliation(deps(c, cp, p, receiptDb(), { mode: 'probe_first' }));
    expect(res.stop).toBe('drained');
    expect(cp.count('beginRun')).toBe(1);
    expect(cp.count('advance')).toBe(1);
    expect(cp.state.syncToken).toBe('fixture-token-fresh');
  });

  it('admitted work runs the legacy pass, with the legacy call sequence after the probe', async () => {
    const work = [[row('app_1'), row('app_2')]];
    const legacyClock = clock();
    const legacy = checkpointStore(legacyClock);
    const legacyReceipts = receiptDb();
    await runReconciliation(deps(legacyClock, legacy, provider(work), legacyReceipts));

    const c = clock();
    const cp = checkpointStore(c);
    const p = provider(work);
    const r = receiptDb();
    const res = await runReconciliation(deps(c, cp, p, r, { mode: 'probe_first' }));
    expect(res.stop).toBe('drained');
    expect(cp.calls).toEqual(['get', ...legacy.calls]);
    expect(r.calls).toEqual(legacyReceipts.calls);
    expect(p.calls).toHaveLength(2); // the probe, then page 1 again under the lease
  });

  it('a full sweep or a continuation goes straight to the leased pass (no probe)', async () => {
    const c = clock();
    const cp = checkpointStore(c, { syncToken: null, tokenIssuedAt: null, status: 'full_resync_required' });
    const p = provider(pagesOf(1, 1));
    const res = await runReconciliation(deps(c, cp, p, receiptDb(), { mode: 'probe_first' }));
    expect(res.mode).toBe('full');
    expect(cp.calls.slice(0, 2)).toEqual(['get', 'beginRun']);
    expect(p.calls).toHaveLength(1);
  });

  it('a refused probe recovers exactly like a legacy pass, without a lease', async () => {
    const c = clock();
    const cp = checkpointStore(c);
    const res = await runReconciliation(deps(c, cp, provider(refused('sync_token_invalid')), receiptDb(), { mode: 'probe_first' }));
    expect(res.stop).toBe('token_rejected');
    expect(cp.count('beginRun')).toBe(0);
    expect(cp.state.status).toBe('full_resync_required');
  });
});

describe('9. legacy call sequences', () => {
  it('the shipped default (receipt lookup on): lease, read, one lookup, a reservation per recorded row, advance, release', async () => {
    const c = clock();
    const cp = checkpointStore(c);
    const r = receiptDb();
    const p = provider(pagesOf(1, 2));
    const res = await runReconciliation(deps(c, cp, p, r));
    expect(res.stop).toBe('drained');
    expect(cp.calls).toEqual(['beginRun', 'get', 'reserveRecoveryEnqueue', 'reserveRecoveryEnqueue', 'advance', 'endRun']);
    expect(r.calls).toEqual(['states', 'record', 'record']);
    expect(p.calls).toHaveLength(1);
  });

  it('ASHBY_RECONCILE_RECEIPT_LOOKUP=off: no lookup and no per-row budget (the pre-S1 page loop); the recovery reservation stays', async () => {
    const c = clock();
    const cp = checkpointStore(c);
    const r = receiptDb(); // the store CAN look up; the switch must stop it
    const res = await runReconciliation(deps(c, cp, provider(pagesOf(1, 2)), r, { caps: { receiptLookup: false } }));
    expect(res.stop).toBe('drained');
    expect(r.calls).toEqual(['record', 'record']);
    expect(cp.calls).toEqual(['beginRun', 'get', 'reserveRecoveryEnqueue', 'reserveRecoveryEnqueue', 'advance', 'endRun']);

    // And the fence shares the PASS budget again: a slow row stops the pass instead of being deferred.
    const c2 = clock();
    const cp2 = checkpointStore(c2);
    const r2 = receiptDb();
    const admit = async (input: { applicationId: string; deadlineAt: number }) => {
      if (input.applicationId === 'app_slow') { c2.advance(300); if (c2.nowMs() >= input.deadlineAt) throw new Error('ashby_history_deadline'); }
      return 'admit' as const;
    };
    const off = await runReconciliation(deps(c2, cp2, provider([[row('app_slow'), row('app_a')]]), r2, {
      admitByHistory: admit, caps: { receiptLookup: false, historyRowMs: 200 },
    }));
    // With the pass budget (60 s) the 300 ms read is not a timeout at all: both rows are recorded.
    expect(off.stop).toBe('drained');
    expect(r2.recorded).toEqual([dedupOf('app_slow'), dedupOf('app_a')]);
  });

  it('a store without the S1 seams is exactly the pre-S1 sequence', async () => {
    const c = clock();
    const cp = checkpointStore(c);
    const bare: CheckpointStore = { ...cp.store };
    delete bare.reserveRecoveryEnqueue;
    delete bare.endRecovery;
    const r = receiptDb({ lookup: false });
    const res = await runReconciliation({ ...deps(c, cp, provider(pagesOf(1, 2)), r), checkpoints: bare });
    expect(res.stop).toBe('drained');
    expect(cp.calls).toEqual(['beginRun', 'get', 'advance', 'endRun']);
    expect(r.calls).toEqual(['record', 'record']);
  });

  it('a multi-page full sweep anchors each page exactly as before', async () => {
    const c = clock();
    const cp = checkpointStore(c, { syncToken: null, tokenIssuedAt: null });
    const r = receiptDb({ lookup: false });
    const res = await runReconciliation(deps(c, cp, provider(pagesOf(3, 2)), r, { caps: { receiptLookup: false } }));
    expect(res.stop).toBe('drained');
    expect(cp.calls.filter((x) => x !== 'reserveRecoveryEnqueue'))
      .toEqual(['beginRun', 'get', 'saveResyncCursor', 'saveResyncCursor', 'advance', 'endRun']);
  });
});

describe('10. stall episodes', () => {
  it('blocked: one entry, nothing while it lasts, one recovery when the stream progresses', async () => {
    const c = clock();
    const cp = checkpointStore(c);
    const p = provider(refused('missing_endpoint_permission'));
    const r = receiptDb();
    const episodes: ReconcileEpisode[] = [];
    const run = () => runReconciliation(deps(c, cp, p, r, { onEpisode: (e) => episodes.push(e) }));

    const first = await run();
    expect(first.episode).toEqual({ kind: 'stalled', reason: 'blocked', code: 'missing_endpoint_permission' });
    for (let i = 0; i < 4; i += 1) { c.advance(MIN); await run(); }
    expect(cp.count('setStall')).toBe(1);
    expect(cp.audits).toEqual([{ stage: 'stalled', reason: 'blocked', code: 'missing_endpoint_permission' }]);

    c.advance(HOUR);
    p.set(pagesOf(1, 1));
    const ok = await run();
    expect(ok.stop).toBe('drained');
    expect(ok.episode).toEqual({ kind: 'recovered', reason: 'blocked', code: null });
    expect(episodes.map((e) => e.kind)).toEqual(['stalled', 'recovered']);
    expect(cp.audits.map((a) => a.stage)).toEqual(['stalled', 'recovered']);
    c.advance(MIN);
    await run();
    expect(cp.count('setStall')).toBe(2);
  });

  it('not advancing: the episode opens on the run that reaches 3, once', async () => {
    const c = clock();
    const cp = checkpointStore(c);
    const episodes: ReconcileEpisode[] = [];
    for (let i = 1; i <= 5; i += 1) {
      // Without anchoring an item cap mid-page makes no durable progress at all.
      const res = await runReconciliation(deps(c, cp, provider(pagesOf(3, 10)), receiptDb({ lookup: false }), {
        caps: { maxItems: 5, anchorDisabled: true }, onEpisode: (e) => episodes.push(e),
      }));
      expect(res.stop).toBe('item_cap');
      expect(episodes, `after run ${i}`).toHaveLength(i >= 3 ? 1 : 0);
      c.advance(MIN);
    }
    expect(episodes[0]).toEqual({ kind: 'stalled', reason: 'not_advancing', code: 'item_cap' });
    expect(cp.count('setStall')).toBe(1);
    expect(cp.audits).toHaveLength(1);
  });

  it('a pass that throws three times opens the episode with the failure category', async () => {
    const c = clock();
    const cp = checkpointStore(c);
    const busy = new AshbyError('http_server_error', { operation: 'application.list', httpStatus: 503, retriable: true });
    const episodes: ReconcileEpisode[] = [];
    for (let i = 1; i <= 4; i += 1) {
      await expect(runReconciliation(deps(c, cp, provider(busy), receiptDb(), {
        onEpisode: (e) => episodes.push(e),
      }))).rejects.toBe(busy);
      expect(episodes).toHaveLength(i >= 3 ? 1 : 0);
      c.advance(MIN);
    }
    expect(episodes[0]).toEqual({ kind: 'stalled', reason: 'not_advancing', code: 'http_server_error' });
    expect(cp.audits).toHaveLength(1);
  });

  it('the first pass after deploy on a long-stuck stream opens one episode, and the sweep closes it', async () => {
    const c = clock();
    const cp = checkpointStore(c, { noProgressRuns: 18_729 });
    const p = provider(refused('incremental_sync_too_large'));
    const r = receiptDb();
    const first = await runReconciliation(deps(c, cp, p, r));
    expect(first.stop).toBe('token_rejected');
    expect(first.episode).toEqual({ kind: 'stalled', reason: 'not_advancing', code: 'token_rejected' });
    p.set(pagesOf(3, 2));
    c.advance(MIN);
    const sweep = await runReconciliation(deps(c, cp, p, r));
    expect(sweep.stop).toBe('drained');
    expect(sweep.episode?.kind).toBe('recovered');
    expect(cp.state.noProgressRuns).toBe(0);
  });
});


// ═══════════════════════════════════════════════════════════════════════════
// The hard recovery cap (review finding 1). Every test asserts, after EVERY
// pass, that the signal jobs the reconcile created since the recovery opened
// never exceed the cap: the bound the owner was given.
// ═══════════════════════════════════════════════════════════════════════════

/** Fresh admitted rows: `n` new applications nobody has seen. */
let freshSeq = 0;
const fresh = (n: number) => Array.from({ length: n }, () => row(`fresh_${freshSeq++}`));

/** Open a recovery the documented way: a token code on an incremental pass. */
async function openRecovery(c: Clock, cp: ReturnType<typeof checkpointStore>, r: ReturnType<typeof receiptDb>) {
  const res = await runReconciliation(deps(c, cp, provider(refused('incremental_sync_too_large')), r));
  expect(res.stop).toBe('token_rejected');
  expect(cp.state.recoveryStartedAt).not.toBeNull();
}

describe('the hard recovery cap', () => {
  it('halts EXACTLY at the cap, records nothing more, and an operator_reviewed resync lifts it', async () => {
    const c = clock();
    const cp = checkpointStore(c);
    const r = receiptDb();
    const episodes: ReconcileEpisode[] = [];
    await openRecovery(c, cp, r);

    const p = provider(pagesOf(6, 30, 'new'));
    let res;
    for (let pass = 0; pass < 10; pass += 1) {
      c.advance(10_000);
      res = await runReconciliation(deps(c, cp, p, r, {
        caps: { maxPages: 2, recoveryMaxEnqueue: CAP }, onEpisode: (e) => episodes.push(e),
      }));
      expect(r.enqueued()).toBeLessThanOrEqual(CAP);
      if (res.stop === 'halted') break;
    }
    expect(res!.stop).toBe('halted');
    expect(r.enqueued()).toBe(CAP);
    expect(cp.reservedTotal()).toBe(CAP);
    expect(cp.state.sweepHaltReason).toBe(HALT_RECOVERY_BUDGET);
    expect(cp.calls).toContain(`haltSweep:${HALT_RECOVERY_BUDGET}`);
    expect(episodes.at(-1)?.reason).toBe('halted');

    // Halted: no Ashby call and nothing recorded until an operator acts.
    const before = p.calls.length;
    for (let i = 0; i < 3; i += 1) {
      c.advance(MIN);
      expect((await runReconciliation(deps(c, cp, p, r))).stop).toBe('halted');
      expect((await runReconciliation(deps(c, cp, p, r, { mode: 'probe_first' }))).stop).toBe('halted');
    }
    expect(p.calls.length).toBe(before);
    expect(r.enqueued()).toBe(CAP);

    // The operator's reviewed resync ends the generation: the sweep may finish.
    await cp.store.requireFullResync(DEFAULT_CHECKPOINT_KEY, 'operator_reviewed');
    for (let pass = 0; pass < 10; pass += 1) {
      c.advance(10_000);
      res = await runReconciliation(deps(c, cp, p, r, { caps: { maxPages: 2, recoveryMaxEnqueue: CAP } }));
      if (res.stop === 'drained') break;
    }
    expect(res!.stop).toBe('drained');
    expect(r.enqueued()).toBe(180);
    expect(cp.state.recoveryStartedAt).toBeNull();
  });

  it('(a) a page that is never saved as a resume point: replays and new rows on it are still counted', async () => {
    const c = clock();
    const cp = checkpointStore(c);
    const r = receiptDb();
    await openRecovery(c, cp, r);
    // Page 1 always holds one row whose history never answers in its own budget,
    // so the page is processed to its end, never anchored, and replayed; and new
    // applications keep arriving on it.
    const admit = async (input: { applicationId: string; deadlineAt: number }) => {
      if (input.applicationId === 'app_never') { c.advance(300); throw new Error('ashby_history_deadline'); }
      return 'admit' as const;
    };
    const p = provider([[row('app_never'), ...fresh(30)]]);
    let res;
    for (let pass = 0; pass < 12; pass += 1) {
      c.advance(10_000);
      res = await runReconciliation(deps(c, cp, p, r, {
        admitByHistory: admit, caps: { historyRowMs: 200, recoveryMaxEnqueue: CAP },
      }));
      expect(r.enqueued(), `pass ${pass}`).toBeLessThanOrEqual(CAP);
      expect(cp.count('saveResyncCursor')).toBe(0);
      if (res.stop === 'halted') break;
      p.set([[row('app_never'), ...fresh(30)]]);
    }
    expect(res!.stop).toBe('halted');
    expect(r.enqueued()).toBe(CAP);
  });

  it('(a) replaying a page after a deferred row: the replayed rows cost no unit, the bound holds', async () => {
    const c = clock();
    const cp = checkpointStore(c);
    const r = receiptDb();
    await openRecovery(c, cp, r);
    let slow = 0;
    const admit = async (input: { applicationId: string; deadlineAt: number }) => {
      if (input.applicationId === 'app_slow' && slow++ < 2) { c.advance(300); throw new Error('ashby_history_deadline'); }
      return 'admit' as const;
    };
    const page = [[row('app_slow'), ...fresh(40)]];
    for (let pass = 0; pass < 3; pass += 1) {
      c.advance(10_000);
      await runReconciliation(deps(c, cp, provider(page), r, {
        admitByHistory: admit, caps: { historyRowMs: 200, recoveryMaxEnqueue: 45 },
      }));
      expect(r.enqueued()).toBeLessThanOrEqual(45);
    }
    // 40 recorded on the first pass; the replays reserve only the slow row.
    expect(r.enqueued()).toBe(41);
    expect(cp.reservedTotal()).toBe(41);
  });

  it('(b) sweep restarts do not reset the count', async () => {
    const c = clock();
    const cp = checkpointStore(c);
    const r = receiptDb();
    await openRecovery(c, cp, r);
    let res;
    const restarts: string[] = [];
    for (let pass = 0; pass < 8; pass += 1) {
      // The anchor goes stale between passes (more than 6 hours): every pass restarts the sweep
      // from page 1, which resets the sweep's own counter, and finds 30 new applications.
      c.advance(7 * HOUR);
      res = await runReconciliation(deps(c, cp, provider([fresh(30), fresh(30)]), r, {
        caps: { maxPages: 1, recoveryMaxEnqueue: 50, sweepMaxRestarts: 100 },
      }));
      restarts.push(res.partialProgress.restartReason);
      expect(r.enqueued(), `pass ${pass}`).toBeLessThanOrEqual(50);
      if (res.stop === 'halted') break;
    }
    expect(res!.stop).toBe('halted');
    expect(restarts).toContain('anchor_stale');
    expect(r.enqueued()).toBe(50);
  });

  describe('(c) an internal resync under another reason does not leave the recovery', () => {
    it('a rejected resumed cursor (resume_cursor_rejected)', async () => {
      const c = clock();
      const cp = checkpointStore(c);
      const r = receiptDb();
      await openRecovery(c, cp, r);
      const caps = { maxPages: 1, recoveryMaxEnqueue: 50 };
      await runReconciliation(deps(c, cp, provider([fresh(30), fresh(30)]), r, { caps }));
      expect(cp.state.resyncCursor).toBe('c1');
      c.advance(10_000);
      await expect(runReconciliation(deps(c, cp, provider(refused('next_cursor_expired')), r, { caps }))).rejects.toBeInstanceOf(AshbyError);
      expect(cp.state.fullResyncReason).toBe('resume_cursor_rejected');
      let res;
      for (let pass = 0; pass < 5; pass += 1) {
        c.advance(10_000);
        res = await runReconciliation(deps(c, cp, provider([fresh(30), fresh(30)]), r, { caps }));
        expect(r.enqueued()).toBeLessThanOrEqual(50);
        if (res.stop === 'halted') break;
      }
      expect(res!.stop).toBe('halted');
      expect(r.enqueued()).toBe(50);
    });

    it('an abandoned sweep (sweep_page_budget)', async () => {
      const c = clock();
      const cp = checkpointStore(c);
      const r = receiptDb();
      await openRecovery(c, cp, r);
      let res;
      for (let pass = 0; pass < 8; pass += 1) {
        c.advance(10_000);
        res = await runReconciliation(deps(c, cp, provider([fresh(20), fresh(20), fresh(20)]), r, {
          caps: { sweepMaxPages: 1, recoveryMaxEnqueue: 50 },
        }));
        expect(r.enqueued()).toBeLessThanOrEqual(50);
        if (res.stop === 'halted') break;
      }
      expect(cp.calls).toContain('requireFullResync:sweep_page_budget');
      expect(res!.stop).toBe('halted');
      expect(r.enqueued()).toBe(50);
    });

    it('schema drift (list_schema_unclassified)', async () => {
      const c = clock();
      const cp = checkpointStore(c);
      const r = receiptDb();
      await openRecovery(c, cp, r);
      const drift = { id: 'app_unreadable' } as OpaqueRecord;
      let res;
      for (let pass = 0; pass < 8; pass += 1) {
        c.advance(10_000);
        res = await runReconciliation(deps(c, cp, provider([[...fresh(20), drift, drift]]), r, {
          caps: { maxUnclassified: 1, recoveryMaxEnqueue: 50 },
        }));
        expect(r.enqueued()).toBeLessThanOrEqual(50);
        if (res.stop === 'halted') break;
      }
      expect(cp.calls).toContain('requireFullResync:list_schema_unclassified');
      expect(res!.stop).toBe('halted');
      expect(r.enqueued()).toBe(50);
    });

    it('a token code on a RESUMED full sweep that sent no token (the cursor is dropped, resume_cursor_rejected)', async () => {
      const c = clock();
      const cp = checkpointStore(c);
      const r = receiptDb();
      await openRecovery(c, cp, r);
      const caps = { maxPages: 1, recoveryMaxEnqueue: 50 };
      await runReconciliation(deps(c, cp, provider([fresh(30), fresh(30)]), r, { caps }));
      c.advance(10_000);
      await expect(runReconciliation(deps(c, cp, provider(refused('sync_token_invalid')), r, { caps }))).rejects.toBeInstanceOf(AshbyError);
      expect(cp.state.fullResyncReason).toBe('resume_cursor_rejected');
      expect(cp.count('requestTokenResync')).toBe(1);
      let res;
      for (let pass = 0; pass < 6; pass += 1) {
        c.advance(HOUR);
        res = await runReconciliation(deps(c, cp, provider([fresh(30), fresh(30)]), r, { caps }));
        expect(r.enqueued()).toBeLessThanOrEqual(50);
        if (res.stop === 'halted') break;
      }
      expect(res!.stop).toBe('halted');
      expect(r.enqueued()).toBe(50);
    });
  });

  it('a rejected cursor after a block, across two machines: still one count', async () => {
    const c = clock();
    const cp = checkpointStore(c);
    const r = receiptDb();
    await openRecovery(c, cp, r);
    const caps = { maxPages: 1, recoveryMaxEnqueue: 50 };
    const machine = (i: number) => ({ owner: `fixture-machine-${i % 2}`, caps });
    await runReconciliation(deps(c, cp, provider([fresh(30), fresh(30)]), r, machine(0)));
    c.advance(10_000);
    // Machine 1 resumes, records 10 more, anchors, and is then refused on its next page: blocked.
    const resumedThenRefused = {
      applicationList: async (params: ApplicationListParams = {}) => {
        if (params.cursor === 'c1') {
          return { results: fresh(10), moreDataAvailable: true, moreDataAvailablePresent: true, nextCursor: 'c2' } as never;
        }
        throw refused('missing_endpoint_permission');
      },
    };
    const blocked = await runReconciliation({
      ...deps(c, cp, provider([]), r, { owner: 'fixture-machine-1', caps: { maxPages: 2, recoveryMaxEnqueue: 50 } }),
      client: resumedThenRefused,
    });
    expect(blocked.stop).toBe('blocked');
    expect(r.enqueued()).toBe(40);
    // After the retry time machine 0 resumes the saved cursor and Ashby rejects it.
    c.advance(HOUR);
    await expect(runReconciliation(deps(c, cp, provider(refused('cursor_invalid')), r, machine(2)))).rejects.toBeInstanceOf(AshbyError);
    expect(cp.state.fullResyncReason).toBe('resume_cursor_rejected');
    let res;
    for (let pass = 3; pass < 10; pass += 1) {
      c.advance(10_000);
      res = await runReconciliation(deps(c, cp, provider([fresh(30), fresh(30)]), r, machine(pass)));
      expect(r.enqueued()).toBeLessThanOrEqual(50);
      if (res.stop === 'halted') break;
    }
    expect(res!.stop).toBe('halted');
    expect(r.enqueued()).toBe(50);
  });

  it('a sweep forced by the 14-day token age opens the recovery before paging, so an early resync cannot escape it', async () => {
    const c = clock();
    const cp = checkpointStore(c, { tokenIssuedAt: c.iso(-15 * 24 * HOUR) });
    const r = receiptDb();
    // First pass: nothing admitted, and the sweep is abandoned at once.
    const unmapped = [[row('x1', 'job_unmapped'), row('x2', 'job_unmapped')], [row('x3', 'job_unmapped')]];
    const first = await runReconciliation(deps(c, cp, provider(unmapped), r, { caps: { sweepMaxPages: 1 } }));
    expect(first.mode).toBe('full');
    expect(cp.state.recoveryStartedAt).not.toBeNull();
    expect(cp.state.fullResyncReason).toBe('sweep_page_budget');
    let res;
    for (let pass = 0; pass < 6; pass += 1) {
      c.advance(10_000);
      res = await runReconciliation(deps(c, cp, provider([fresh(30), fresh(30)]), r, { caps: { maxPages: 1, recoveryMaxEnqueue: 40 } }));
      expect(r.enqueued()).toBeLessThanOrEqual(40);
      if (res.stop === 'halted') break;
    }
    expect(res!.stop).toBe('halted');
    expect(r.enqueued()).toBe(40);
  });

  it('a drained sweep ends the recovery; an ordinary sweep afterwards uses the general budget', async () => {
    const c = clock();
    const cp = checkpointStore(c);
    const r = receiptDb();
    await openRecovery(c, cp, r);
    const done = await runReconciliation(deps(c, cp, provider([fresh(10), fresh(10)]), r, { caps: { recoveryMaxEnqueue: CAP } }));
    expect(done.stop).toBe('drained');
    expect(cp.state.recoveryStartedAt).toBeNull();
    expect(cp.count('endRecovery')).toBe(1);
    // No token ever since? A full sweep with no recovery open is not capped.
    await cp.store.requireFullResync(DEFAULT_CHECKPOINT_KEY, 'fixture_reason');
    let res;
    for (let pass = 0; pass < 10; pass += 1) {
      c.advance(10_000);
      res = await runReconciliation(deps(c, cp, provider([fresh(60), fresh(60), fresh(60)]), r, { caps: { maxPages: 1, recoveryMaxEnqueue: CAP } }));
      if (res.stop === 'drained') break;
    }
    expect(res!.stop).toBe('drained');
    expect(r.enqueued()).toBe(200);
  });

  it('a failed reservation records nothing (fails closed)', async () => {
    const c = clock();
    const cp = checkpointStore(c);
    const r = receiptDb();
    await openRecovery(c, cp, r);
    cp.store.reserveRecoveryEnqueue = async () => { throw new Error('ashby_recovery_reserve_error'); };
    await expect(runReconciliation(deps(c, cp, provider([fresh(5)]), r))).rejects.toThrow('ashby_recovery_reserve_error');
    expect(r.enqueued()).toBe(0);
  });
});

// ── Review finding 2: a halt is visible, whatever the order of events ────────

/** readBacklog over the fake store's row (snake_case, as PostgREST returns it). */
function backlogFromState(state: Record<string, unknown>) {
  const row = {
    no_progress_runs: state.noProgressRuns, last_success_at: state.lastSuccessAt,
    blocked_code: state.blockedCode, blocked_since: state.blockedSince, next_retry_at: state.nextRetryAt,
    stalled_since: state.stalledSince, stalled_reason: state.stalledReason,
    sweep_halted_at: state.sweepHaltedAt, sweep_halt_reason: state.sweepHaltReason,
    recovery_started_at: state.recoveryStartedAt, recovery_enqueued: state.recoveryEnqueued,
  };
  const make = (table: string, head: boolean) => {
    const api: Record<string, unknown> = {
      eq: () => api, in: () => api, like: () => api, order: () => api, limit: () => api,
      maybeSingle: async () => ({ data: table === 'ashby_sync_checkpoints' ? row : null, error: null }),
      then: (onOk: (r: unknown) => unknown) => Promise.resolve(onOk(head ? { count: 0, error: null } : { data: [], error: null })),
    };
    return api;
  };
  return {
    from: (table: string) => ({ select: (_s: string, o?: { head?: boolean }) => make(table, Boolean(o?.head)) }),
    rpc: async () => ({ data: {}, error: null }),
  } as never;
}

describe('a halt is always visible (finding 2)', () => {
  it.each(['legacy', 'probe_first'] as const)('the deploy sequence in %s mode ends halted, visible and degraded', async (mode) => {
    const c = clock();
    const cp = checkpointStore(c, { noProgressRuns: 18_729 });
    const r = receiptDb();
    const caps = { recoveryMaxEnqueue: 5 };
    const p = provider(refused('incremental_sync_too_large'));
    // 1: the token is refused (legacy: the long-stuck stream opens a not_advancing episode).
    expect((await runReconciliation(deps(c, cp, p, r, { mode, caps }))).stop).toBe('token_rejected');
    // 2: the recovery sweep reaches the cap on its first page, without anchoring anything.
    p.set([fresh(30), fresh(30)]);
    c.advance(MIN);
    expect((await runReconciliation(deps(c, cp, p, r, { mode, caps }))).stop).toBe('halted');
    expect(r.enqueued()).toBe(5);
    // 3: further passes do nothing (probe_first: no lease at all).
    c.advance(MIN);
    expect((await runReconciliation(deps(c, cp, p, r, { mode, caps }))).stop).toBe('halted');

    expect(cp.state.stalledReason).toBe('halted');
    const now = c.nowMs();
    const backlog = await readBacklog(backlogFromState(cp.state as never), now);
    expect(backlog.reconcileHaltReason).toBe(HALT_RECOVERY_BUDGET);
    const verdict = evaluateDegradation({ active: true, scheduler: { registeredInThisProcess: false, running: false, loops: [] } as never, backlog });
    expect(verdict.reasons).toContain('reconciliation_halted');
    expect(backlog.reconcileSyncDegraded).toBe(false);
    const later = await readBacklog(backlogFromState(cp.state as never), now + 16 * MIN);
    expect(later.reconcileSyncDegraded).toBe(true);
  });

  it('a stale not_advancing episode is updated to halted once (one write, one audit row)', async () => {
    const c = clock();
    const cp = checkpointStore(c, {
      stalledSince: c.iso(-HOUR), stalledReason: 'not_advancing',
      sweepHaltedAt: c.iso(-MIN), sweepHaltReason: HALT_RECOVERY_BUDGET,
    });
    const episodes: ReconcileEpisode[] = [];
    for (let i = 0; i < 3; i += 1) {
      await runReconciliation(deps(c, cp, provider([[]]), receiptDb(), { mode: 'probe_first', onEpisode: (e) => episodes.push(e) }));
      c.advance(MIN);
    }
    expect(episodes).toEqual([{ kind: 'changed', reason: 'halted', code: HALT_RECOVERY_BUDGET }]);
    expect(cp.audits).toEqual([{ stage: 'stall_changed', reason: 'halted', code: HALT_RECOVERY_BUDGET }]);
    expect(cp.state.stalledSince).toBe(new Date(T0 - HOUR).toISOString());
  });

  it('health shows a halt from the checkpoint even when no episode says so', async () => {
    const c = clock();
    const backlog = await readBacklog(backlogFromState({
      noProgressRuns: 0, sweepHaltedAt: c.iso(-20 * MIN), sweepHaltReason: HALT_RECOVERY_BUDGET,
      stalledSince: null, stalledReason: null,
    }), c.nowMs());
    expect(backlog.reconcileHaltedAt).toBe(c.iso(-20 * MIN));
    expect(backlog.reconcileSyncDegraded).toBe(true);
    expect(evaluateDegradation({ active: true, scheduler: { registeredInThisProcess: false, running: false, loops: [] } as never, backlog }).reasons)
      .toContain('reconciliation_halted');
  });
});

// ── Review finding 4: no id-shaped "code" is ever stored, audited or reported ──

describe('a provider code that is not an identifier (finding 4)', () => {
  it.each([
    ['a UUID', '1b4e28ba-2fa1-11d2-883f-0016d3cca427'],
    ['a dotted id', 'app.12345.stage'],
  ])('%s becomes unrecognized_code in the block, the episode and the result', async (_label, code) => {
    const c = clock();
    const cp = checkpointStore(c);
    const episodes: ReconcileEpisode[] = [];
    expect(classifyListFailure(refused(code))).toEqual({ kind: 'block', code: 'unrecognized_code' });
    const res = await runReconciliation(deps(c, cp, provider(refused(code)), receiptDb(), { onEpisode: (e) => episodes.push(e) }));
    expect(res.blocked?.code).toBe('unrecognized_code');
    expect(cp.state.blockedCode).toBe('unrecognized_code');
    expect(episodes[0]?.code).toBe('unrecognized_code');
    const everything = JSON.stringify([cp.calls, cp.audits, cp.state, res, episodes]);
    expect(everything).not.toContain(code);
  });
});

// ── The token rule at bulk scale (ASHBY_RECONCILE_TOKEN_RULE) ────────────────
//
// The owner's process: a bulk upload of a few hundred candidates straight into
// the AI screening stage. Reconciliation is the only path that imports them, so
// it must record every row once, advance the token once, and go idle again.

/** The checkpoint fixture's stored value, and the one the final page hands out. */
const FIXTURE_SENT = 'fixture-token-1';
const FIXTURE_NEXT = 'fixture-token-2';

/**
 * Ashby as its pagination guide describes it. A request carrying `sent` sees
 * `window`, with `sent` echoed back on every page while more data is available
 * and `next` on the final page. Any other token sees one empty page (nothing
 * changed since it), whose final token is new again.
 */
function ashbyLike(window: OpaqueRecord[][], sent = FIXTURE_SENT, next = FIXTURE_NEXT) {
  const calls: ApplicationListParams[] = [];
  return {
    calls,
    client: {
      applicationList: async (params: ApplicationListParams = {}) => {
        calls.push({ cursor: params.cursor, syncToken: params.syncToken, limit: params.limit });
        const pages = params.syncToken === sent ? window : [[]];
        const idx = params.cursor ? Number(params.cursor.slice(1)) : 0;
        const more = idx < pages.length - 1;
        return {
          results: pages[idx] ?? [],
          moreDataAvailable: more,
          moreDataAvailablePresent: true,
          nextCursor: more ? `c${idx + 1}` : undefined,
          syncToken: more ? params.syncToken : params.syncToken === sent ? next : `${params.syncToken ?? 'full'}-later`,
        } as never;
      },
    },
  };
}

/** Each history read costs 0.7 s of the fake clock, like a real one under load. */
function historyAt700ms(c: Clock) {
  const reads: string[] = [];
  return {
    reads,
    admit: async (input: { applicationId: string; deadlineAt: number }) => {
      reads.push(input.applicationId);
      c.advance(700);
      if (c.nowMs() >= input.deadlineAt) throw new Error('ashby_history_deadline');
      return 'admit' as const;
    },
  };
}

describe('the token rule at bulk scale (T5, T6)', () => {
  it('T5: a bulk of 300 into the AI stage is recorded exactly once over consecutive passes, the token advances once, the next probe is idle', async () => {
    const c = clock();
    const cp = checkpointStore(c);
    const r = receiptDb();
    const fence = historyAt700ms(c);
    const bulk = pagesOf(3, 100, 'bulk');
    const p = ashbyLike(bulk);
    const stops: string[] = [];
    for (let pass = 0; pass < 8 && !stops.includes('drained'); pass += 1) {
      const res = await runReconciliation(deps(c, cp, p, r, {
        mode: 'probe_first', admitByHistory: fence.admit, caps: { deadlineMs: 60_000 },
      }));
      stops.push(res.stop);
      expect(res.stop).not.toBe('halted');
      c.advance(2 * MIN);
    }
    // 85 rows fit one 60 s pass at 0.7 s each; recorded rows cost no history read on a replay.
    expect(stops).toEqual(['history_unavailable', 'history_unavailable', 'history_unavailable', 'drained']);
    expect(r.recorded).toHaveLength(300);
    expect(new Set(r.recorded).size).toBe(300);
    expect(r.enqueued()).toBe(300);
    // No halt, no recovery generation, no resync of any kind.
    expect(cp.count('haltSweep')).toBe(0);
    expect(cp.count('requestTokenResync')).toBe(0);
    expect(cp.count('requireFullResync')).toBe(0);
    expect(cp.state.recoveryStartedAt).toBeNull();
    // Every request of the sweep sent the stored token; the token advanced once, to the final page's.
    expect(p.calls.every((call) => call.syncToken === FIXTURE_SENT)).toBe(true);
    expect(cp.count('advance')).toBe(1);
    expect(cp.state.syncToken).toBe(FIXTURE_NEXT);
    expect(cp.state.pagesLastRun).toBeLessThan(20);

    // The next probe sends the new token, finds nothing new, and writes nothing.
    cp.reset();
    const idle = await runReconciliation(deps(c, cp, p, r, { mode: 'probe_first', admitByHistory: fence.admit }));
    expect(idle.stop).toBe('idle');
    expect(p.calls.at(-1)?.syncToken).toBe(FIXTURE_NEXT);
    expect(cp.writes()).toEqual([]);
  });

  it('under first_seen (the old rule): a 300-change window leaves the token frozen and every probe re-pages it', async () => {
    const c = clock();
    const cp = checkpointStore(c);
    const r = receiptDb();
    // The production shape: a window of changes on other stages (a bulk move elsewhere), nothing admitted.
    const window = Array.from({ length: 3 }, (_, pg) => Array.from({ length: 100 }, (_, i) => row(`moved_${pg}_${i}`, 'job_1', 'stage_other')));
    const p = ashbyLike(window);
    const first = await runReconciliation(deps(c, cp, p, r, { mode: 'probe_first', tokenRule: 'first_seen' }));
    expect(first.stop).toBe('drained');
    expect(cp.state.syncToken).toBe(FIXTURE_SENT);
    expect(first.tokenNotAdvanced).toBe(true);
    c.advance(2 * MIN);
    const again = await runReconciliation(deps(c, cp, p, r, { mode: 'probe_first', tokenRule: 'first_seen' }));
    expect(again.stop).toBe('drained');
    expect(again.pages).toBe(3);
    expect(again.skipped.stageNotAi).toBe(300);
    expect(cp.state.syncToken).toBe(FIXTURE_SENT);

    // The fixed rule on the same stream: one pass installs the final page token, and the probe is idle.
    c.advance(2 * MIN);
    const fixed = await runReconciliation(deps(c, cp, p, r, { mode: 'probe_first' }));
    expect(fixed.stop).toBe('drained');
    expect(fixed.tokenNotAdvanced).toBeUndefined();
    expect(cp.state.syncToken).toBe(FIXTURE_NEXT);
    c.advance(2 * MIN);
    expect((await runReconciliation(deps(c, cp, p, r, { mode: 'probe_first' }))).stop).toBe('idle');
  });

  it('T6: inside an open recovery generation a bulk of 150 still halts at 100 and health says reconciliation_halted', async () => {
    const c = clock();
    const cp = checkpointStore(c);
    const r = receiptDb();
    await openRecovery(c, cp, r);
    c.advance(MIN);
    const res = await runReconciliation(deps(c, cp, provider([fresh(100), fresh(50)]), r, {
      caps: { recoveryMaxEnqueue: CAP }, tokenRule: 'final',
    }));
    expect(res.stop).toBe('halted');
    expect(r.enqueued()).toBe(CAP);
    expect(cp.state.sweepHaltReason).toBe(HALT_RECOVERY_BUDGET);
    const backlog = await readBacklog(backlogFromState(cp.state as never), c.nowMs());
    const verdict = evaluateDegradation({ active: true, scheduler: { registeredInThisProcess: false, running: false, loops: [] } as never, backlog });
    expect(verdict.reasons).toContain('reconciliation_halted');
  });
});

describe('probe_first after a large window', () => {
  it('takes ONE leased pass to rewrite pages_last_run, then is idle again', async () => {
    const c = clock();
    const cp = checkpointStore(c, { pagesLastRun: 30, lastSuccessAt: c.iso(-MIN), tokenIssuedAt: c.iso(-MIN) });
    const p = ashbyLike([]);
    const first = await runReconciliation(deps(c, cp, p, receiptDb(), { mode: 'probe_first' }));
    expect(first.stop).toBe('drained');
    expect(cp.count('beginRun')).toBe(1);
    expect(cp.state.pagesLastRun).toBe(1);
    c.advance(2 * MIN);
    cp.reset();
    const second = await runReconciliation(deps(c, cp, p, receiptDb(), { mode: 'probe_first' }));
    expect(second.stop).toBe('idle');
    expect(cp.writes()).toEqual([]);
  });

  it('a window under the threshold, or the old rule, keeps the probe exactly as before', async () => {
    for (const [pagesLastRun, tokenRule] of [[19, 'final'], [30, 'first_seen']] as const) {
      const c = clock();
      const cp = checkpointStore(c, { pagesLastRun });
      const res = await runReconciliation(deps(c, cp, ashbyLike([]), receiptDb(), { mode: 'probe_first', tokenRule }));
      expect(res.stop).toBe('idle');
      expect(cp.calls).toEqual(['get']);
    }
  });
});
