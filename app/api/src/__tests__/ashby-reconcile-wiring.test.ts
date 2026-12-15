/**
 * M045 S1: the reconcile recovery's production wiring and health surface.
 *
 *  - stores.ts calls each new RPC with exactly the parameter names the M045 S1
 *    migration declares (a rename on either side would leave every domain test
 *    green and silently disable the recovery in production), and reads the new
 *    checkpoint columns;
 *  - the migration's posture: additive, lock timeout first, schema reload last,
 *    service-role only, no chk_audit_action re-creation;
 *  - runtime-health reports the blocked state and the stall episode, degrades on
 *    `reconciliation_blocked`, and says `reconcileSyncDegraded` only after 15
 *    minutes of one episode.
 *
 * Zero network, zero DB. Made-up values only.
 */
import { describe, it, expect } from 'vitest';
import { readdirSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import type { SupabaseClient } from '@supabase/supabase-js';
import { createCheckpointStore, createReceiptStore } from '../integrations/ashby/stores.js';
import {
  evaluateDegradation,
  isReconcileSyncDegraded,
  readBacklog,
  RECONCILE_SYNC_DEGRADED_AFTER_SEC,
  DEGRADE_THRESHOLDS,
  reconcileStaleAfterSec,
  type BacklogView,
} from '../integrations/ashby/runtime-health.js';
import { loadAshbyRuntimeConfig, describeAshbyRuntime, loadAshbyConfig } from '../integrations/ashby/config.js';

const here = path.dirname(fileURLToPath(import.meta.url));
const MIGRATIONS = path.resolve(here, '../../../supabase/migrations');
// Found by name, not number, so a renumber at merge touches one file name only.
const MIGRATION_FILE = readdirSync(MIGRATIONS).filter((f) => f.endsWith('_ashby_reconcile_recovery.sql'));
const SQL = readFileSync(path.join(MIGRATIONS, MIGRATION_FILE[0] ?? 'missing.sql'), 'utf8');
const CODE = SQL.split('\n').filter((l) => !l.trimStart().startsWith('--')).join('\n').trim();

/** The parameter names one function of the migration declares, in order. */
function params(fn: string): string[] {
  const m = CODE.match(new RegExp(`create or replace function screening_v2\\.${fn}\\(([\\s\\S]*?)\\)\\s*returns`));
  if (!m) throw new Error(`no ${fn}`);
  return [...m[1]!.matchAll(/\b(p_[a-z_]+)\b/g)].map((x) => x[1]!);
}

type RpcCall = { fn: string; args: Record<string, unknown> };

function fakeClient(opts: { rpc?: (fn: string, args: Record<string, unknown>) => unknown; row?: Record<string, unknown> | null }) {
  const calls: RpcCall[] = [];
  let columns = '';
  const client = {
    rpc(fn: string, args: Record<string, unknown>) {
      calls.push({ fn, args });
      const data = opts.rpc ? opts.rpc(fn, args) : { status: 'ok' };
      return Promise.resolve(data instanceof Error ? { data: null, error: data } : { data, error: null });
    },
    from() {
      const builder = {
        select(cols: string) { columns = cols; return builder; },
        eq() { return builder; },
        maybeSingle() { return Promise.resolve({ data: opts.row ?? null, error: null }); },
      };
      return builder;
    },
  } as unknown as SupabaseClient;
  return { client, calls, columns: () => columns };
}

describe('the migration', () => {
  it('is one file, sets a lock timeout first and reloads the schema cache last', () => {
    expect(MIGRATION_FILE).toHaveLength(1);
    expect(CODE.startsWith("set local lock_timeout = '10s';")).toBe(true);
    expect(CODE.endsWith("notify pgrst, 'reload schema';")).toBe(true);
  });

  it('is additive: no drop, no truncate, no delete, no rewrite of an existing function, no new audit action list', () => {
    expect(CODE).not.toMatch(/\bdrop\s+(table|view|function|index|trigger|type|column|constraint|policy|schema)\b/i);
    expect(CODE).not.toMatch(/\btruncate\b/i);
    expect(CODE).not.toMatch(/\bdelete\s+from\b/i);
    expect(CODE).not.toMatch(/chk_audit_action/);
    // Only these seven functions, all new.
    expect([...CODE.matchAll(/create or replace function screening_v2\.([a-z_]+)\(/g)].map((m) => m[1]).sort()).toEqual([
      'ashby_receipt_states', 'block_ashby_sync', 'end_ashby_recovery', 'request_ashby_token_resync',
      'reserve_ashby_recovery_enqueue', 'set_ashby_reconcile_stall', 'unblock_ashby_sync',
    ]);
    for (const existing of ['mark_ashby_sync_full_resync', 'advance_ashby_sync_checkpoint', 'begin_ashby_sync_run',
      'end_ashby_sync_run', 'save_ashby_resync_cursor', 'halt_ashby_sync_sweep', 'record_ashby_event_receipt']) {
      expect(CODE).not.toMatch(new RegExp(`create or replace function screening_v2\\.${existing}\\(`));
    }
    // The one table it changes gets new columns only, each `if not exists`.
    const alters = [...CODE.matchAll(/alter table screening_v2\.([a-z_]+)\s+(\w+)/g)].map((m) => `${m[1]} ${m[2]}`);
    expect(new Set(alters)).toEqual(new Set(['ashby_sync_checkpoints add']));
    expect(CODE).toMatch(/add column if not exists blocked_code/);
    expect(CODE).not.toMatch(/\badd column (?!if not exists)/);
    expect(CODE).not.toMatch(/\bupdate screening_v2\.(?!ashby_sync_checkpoints\b)/);
    expect([...CODE.matchAll(/insert into screening_v2\.([a-z_]+)/g)].map((m) => m[1]).sort())
      .toEqual(['ashby_sync_checkpoints', 'ashby_sync_checkpoints', 'audit_events', 'audit_events', 'audit_events']);
  });

  it('every function is SECURITY DEFINER with a pinned search_path, revoked from browser roles, granted to service_role', () => {
    for (const fn of ['ashby_receipt_states', 'block_ashby_sync', 'unblock_ashby_sync', 'request_ashby_token_resync',
      'set_ashby_reconcile_stall', 'reserve_ashby_recovery_enqueue', 'end_ashby_recovery']) {
      const body = CODE.slice(CODE.indexOf(`function screening_v2.${fn}(`));
      expect(body.slice(0, 600)).toMatch(/security definer\s+set search_path = pg_catalog, screening_v2/);
      expect(CODE).toMatch(new RegExp(`revoke all on function screening_v2\\.${fn}\\([^)]*\\)\\s+from public, anon, authenticated;`));
      expect(CODE).toMatch(new RegExp(`grant execute on function screening_v2\\.${fn}\\([^)]*\\)\\s+to service_role;`));
    }
  });
});

describe('stores.ts wiring', () => {
  it('get() reads the new columns and maps them', async () => {
    const { client, columns } = fakeClient({ row: {
      sync_token: 'fixture-token', status: 'idle', token_issued_at: null, last_success_at: null,
      full_resync_reason: 'incremental_sync_too_large', no_progress_runs: 4,
      blocked_code: 'missing_endpoint_permission', blocked_since: '2026-12-11T10:00:00.000Z',
      next_retry_at: '2026-12-11T10:02:00.000Z', token_resync_at: '2026-12-11T09:00:00.000Z',
      stalled_since: '2026-12-11T10:00:00.000Z', stalled_reason: 'blocked',
    } });
    const cp = await createCheckpointStore(client).get('application.list');
    for (const col of ['full_resync_reason', 'no_progress_runs', 'blocked_code', 'blocked_since', 'next_retry_at',
      'token_resync_at', 'stalled_since', 'stalled_reason']) {
      expect(columns()).toContain(col);
    }
    expect(cp).toMatchObject({
      fullResyncReason: 'incremental_sync_too_large', noProgressRuns: 4,
      blockedCode: 'missing_endpoint_permission', blockedSince: '2026-12-11T10:00:00.000Z',
      nextRetryAt: '2026-12-11T10:02:00.000Z', tokenResyncAt: '2026-12-11T09:00:00.000Z',
      stalledSince: '2026-12-11T10:00:00.000Z', stalledReason: 'blocked',
    });
  });

  it('calls each new RPC with exactly the migration parameter names', async () => {
    const { client, calls } = fakeClient({
      rpc: (fn) => (fn === 'block_ashby_sync'
        ? { status: 'entered', attempts: 1, next_retry_at: '2026-12-11T10:02:00.000Z' }
        : { status: 'ok' }),
    });
    const store = createCheckpointStore(client);
    await store.requestTokenResync!({ checkpointKey: 'application.list', code: 'sync_token_invalid', windowSeconds: 21_600 });
    const block = await store.block!({ checkpointKey: 'application.list', code: 'missing_endpoint_permission' });
    await store.unblock!('application.list');
    await store.setStall!({ checkpointKey: 'application.list', stalled: true, reason: 'blocked', code: 'missing_endpoint_permission' });
    await store.reserveRecoveryEnqueue!({ checkpointKey: 'application.list', cap: 100, startReason: 'sync_token_age', units: 0 });
    await store.endRecovery!('application.list');

    const named = (fn: string) => calls.find((c) => c.fn === fn)!;
    // The API sends every parameter but the clock (`p_now` keeps its default).
    const declared = (fn: string) => params(fn).filter((p) => p !== 'p_now');
    for (const fn of ['request_ashby_token_resync', 'block_ashby_sync', 'unblock_ashby_sync', 'set_ashby_reconcile_stall',
      'reserve_ashby_recovery_enqueue', 'end_ashby_recovery']) {
      expect(Object.keys(named(fn).args).sort(), fn).toEqual(declared(fn).sort());
    }
    expect(named('request_ashby_token_resync').args).toEqual({
      p_checkpoint_key: 'application.list', p_code: 'sync_token_invalid', p_window_seconds: 21_600,
    });
    expect(block).toEqual({ status: 'entered', attempts: 1, nextRetryAt: '2026-12-11T10:02:00.000Z' });
    expect(named('reserve_ashby_recovery_enqueue').args).toEqual({
      p_checkpoint_key: 'application.list', p_cap: 100, p_start_reason: 'sync_token_age', p_units: 0,
    });
  });

  it('a failed RPC throws (the pass fails loudly rather than pretending it recovered)', async () => {
    const { client } = fakeClient({ rpc: () => new Error('db down') });
    const store = createCheckpointStore(client);
    await expect(store.requestTokenResync!({ checkpointKey: 'k', code: 'sync_token_invalid', windowSeconds: 60 })).rejects.toThrow('ashby_token_resync_error');
    await expect(store.block!({ checkpointKey: 'k', code: 'x' })).rejects.toThrow('ashby_sync_block_error');
    // The hard cap fails closed: a reservation error throws, so nothing is recorded.
    await expect(store.reserveRecoveryEnqueue!({ checkpointKey: 'k', cap: 100 })).rejects.toThrow('ashby_recovery_reserve_error');
  });

  it('receipt states: the migration\'s parameter names, chunks of 100, keyed by receipt id', async () => {
    const { client, calls } = fakeClient({
      rpc: (_fn, args) => ({
        status: 'ok',
        rows: (args.p_webhook_action_ids as string[]).map((id, i) => ({
          webhook_action_id: id, status: i % 2 === 0 ? 'processed' : null, live_job: i % 3 === 0,
        })),
      }),
    });
    const items = Array.from({ length: 250 }, (_, i) => ({ webhookActionId: `stage:app_${i}:s`, dedupKey: `key_${i}` }));
    const states = await createReceiptStore(client).states!({ action: 'candidateStageChange', items });
    expect(calls.map((c) => (c.args.p_webhook_action_ids as string[]).length)).toEqual([100, 100, 50]);
    expect(Object.keys(calls[0]!.args).sort()).toEqual(params('ashby_receipt_states').sort());
    expect(calls[0]!.args.p_dedup_keys).toEqual(items.slice(0, 100).map((i) => i.dedupKey));
    expect(states.size).toBe(250);
    expect(states.get('stage:app_0:s')).toEqual({ status: 'processed', liveJob: true });
    expect(states.get('stage:app_1:s')).toEqual({ status: null, liveJob: false });
  });

  it('receipt states throw on an error or an unexpected answer (the caller then changes nothing)', async () => {
    const items = [{ webhookActionId: 'a', dedupKey: 'k' }];
    await expect(createReceiptStore(fakeClient({ rpc: () => new Error('x') }).client).states!({ action: 'a', items }))
      .rejects.toThrow('ashby_receipt_states_error');
    await expect(createReceiptStore(fakeClient({ rpc: () => ({ status: 'too_many' }) }).client).states!({ action: 'a', items }))
      .rejects.toThrow('ashby_receipt_states_unexpected');
  });
});

// ── Health ───────────────────────────────────────────────────────────────────

const BASE_BACKLOG: BacklogView = {
  queuePending: 0, dlqDepth: 0, oldestPendingAgeSec: null,
  operationsPending: 0, operationsFailed: 0, operationsAwaitingDelivery: 0,
  operationsBlockedPrerequisite: 0, operationsBlockedFailedIngestion: 0, operationsFailedPrerequisite: 0,
  ingestionStuckQueued: 0, ingestionStuckFetching: 0, ingestionStuckScanning: 0,
  ingestionStuckExtracting: 0, ingestionStuckStructuring: 0, ingestionFailedParse: 0,
  scannerDeferredJobs: 0, scannerDeferredOldestAgeSec: null, writebackPending: 0,
  reconcileNoProgressRuns: 0, reconcileLastSuccessAt: null,
};
const SCHEDULER = { registeredInThisProcess: false, running: false, loops: [] } as never;

/** A PostgREST fake for readBacklog: counts are zero, the checkpoint row is given. */
function backlogClient(checkpoint: Record<string, unknown> | null) {
  let selected = '';
  const make = (table: string, head: boolean) => {
    const api: Record<string, unknown> = {
      eq: () => api, in: () => api, like: () => api, order: () => api, limit: () => api,
      maybeSingle: async () => ({ data: table === 'ashby_sync_checkpoints' ? checkpoint : null, error: null }),
      then: (onOk: (r: unknown) => unknown) => Promise.resolve(onOk(head ? { count: 0, error: null } : { data: [], error: null })),
    };
    return api;
  };
  return {
    client: {
      from: (table: string) => ({
        select: (sel: string, opts?: { head?: boolean }) => {
          if (table === 'ashby_sync_checkpoints') selected = sel;
          return make(table, Boolean(opts?.head));
        },
      }),
      rpc: async () => ({ data: {}, error: null }),
    } as never,
    selected: () => selected,
  };
}

describe('health', () => {
  const now = Date.parse('2026-12-11T10:30:00.000Z');

  it('a blocked stream degrades with reconciliation_blocked; a halted episode with reconciliation_halted', () => {
    const blocked = evaluateDegradation({ active: true, scheduler: SCHEDULER, backlog: { ...BASE_BACKLOG, reconcileBlockedCode: 'missing_endpoint_permission' } });
    expect(blocked.status).toBe('degraded');
    expect(blocked.reasons).toContain('reconciliation_blocked');
    // The code is a separate field, never part of the reason.
    expect(blocked.reasons.join(',')).not.toContain('missing_endpoint_permission');
    const halted = evaluateDegradation({ active: true, scheduler: SCHEDULER, backlog: { ...BASE_BACKLOG, reconcileHaltedAt: '2026-12-11T10:00:00.000Z' } });
    expect(halted.reasons).toContain('reconciliation_halted');
    expect(evaluateDegradation({ active: true, scheduler: SCHEDULER, backlog: BASE_BACKLOG }).reasons).toEqual([]);
  });

  it('readBacklog reports the blocked state and the episode, degraded only after 15 minutes', async () => {
    const fresh = backlogClient({
      no_progress_runs: 0, last_success_at: null, blocked_code: 'missing_endpoint_permission',
      blocked_since: '2026-12-11T10:20:00.000Z', next_retry_at: '2026-12-11T10:22:00.000Z',
      stalled_since: '2026-12-11T10:20:00.000Z', stalled_reason: 'blocked',
    });
    const b = await readBacklog(fresh.client, now);
    for (const col of ['blocked_code', 'blocked_since', 'next_retry_at', 'stalled_since', 'stalled_reason']) {
      expect(fresh.selected()).toContain(col);
    }
    expect(b).toMatchObject({
      reconcileBlockedCode: 'missing_endpoint_permission',
      reconcileBlockedSince: '2026-12-11T10:20:00.000Z',
      reconcileNextRetryAt: '2026-12-11T10:22:00.000Z',
      reconcileStalledSince: '2026-12-11T10:20:00.000Z',
      reconcileStalledReason: 'blocked',
      reconcileSyncDegraded: false,
    });
    const old = await readBacklog(backlogClient({ stalled_since: '2026-12-11T10:14:00.000Z', stalled_reason: 'not_advancing' }).client, now);
    expect(old.reconcileSyncDegraded).toBe(true);
    const none = await readBacklog(backlogClient({ no_progress_runs: 0 }).client, now);
    expect(none).toMatchObject({ reconcileBlockedCode: null, reconcileStalledSince: null, reconcileSyncDegraded: false });
  });

  it('isReconcileSyncDegraded: strictly more than 15 minutes of one episode', () => {
    expect(RECONCILE_SYNC_DEGRADED_AFTER_SEC).toBe(900);
    const since = '2026-12-11T10:00:00.000Z';
    const t = Date.parse(since);
    expect(isReconcileSyncDegraded(since, t + 900_000)).toBe(false);
    expect(isReconcileSyncDegraded(since, t + 900_001)).toBe(true);
    expect(isReconcileSyncDegraded(null, t + 10 * 900_000)).toBe(false);
    expect(isReconcileSyncDegraded('not a time', t)).toBe(false);
    // The earliest of several instants counts.
    expect(isReconcileSyncDegraded([null, '2026-12-11T10:10:00.000Z', since], t + 900_001)).toBe(true);
    expect(isReconcileSyncDegraded([null, undefined], t + 10 * 900_000)).toBe(false);
  });

  it('a code that is not an identifier (a UUID, a dotted id) or an instant that is not clean never reaches the surface', async () => {
    for (const code of ['has a space', '1b4e28ba-2fa1-11d2-883f-0016d3cca427', 'app.12345.stage']) {
      const b = await readBacklog(backlogClient({
        blocked_code: code, stalled_since: 'nonsense', sweep_halted_at: '2026-12-11T10:00:00.000Z', sweep_halt_reason: code,
      }).client, now);
      expect(b.reconcileBlockedCode).toBe('unrecognized_code');
      expect(b.reconcileHaltReason).toBe('unrecognized_code');
      expect(b.reconcileStalledSince).toBeNull();
      expect(JSON.stringify(b)).not.toContain(code);
    }
  });

  it('a halt is read from the checkpoint row itself, with its reason in its own field', async () => {
    const b = await readBacklog(backlogClient({
      no_progress_runs: 0, sweep_halted_at: '2026-12-11T10:10:00.000Z', sweep_halt_reason: 'recovery_enqueue_budget',
      recovery_started_at: '2026-12-11T10:00:00.000Z', recovery_enqueued: 100,
      // A stale episode says something else entirely.
      stalled_since: '2026-12-11T10:00:00.000Z', stalled_reason: 'not_advancing',
    }).client, now);
    expect(b).toMatchObject({
      reconcileHaltedAt: '2026-12-11T10:10:00.000Z', reconcileHaltReason: 'recovery_enqueue_budget',
      reconcileRecoveryStartedAt: '2026-12-11T10:00:00.000Z', reconcileRecoveryEnqueued: 100,
      reconcileSyncDegraded: true,
    });
    const verdict = evaluateDegradation({ active: true, scheduler: SCHEDULER, backlog: b });
    expect(verdict.reasons).toContain('reconciliation_halted');
    expect(verdict.reasons.join(',')).not.toContain('recovery_enqueue_budget');
  });
});

describe('the switch', () => {
  it('ASHBY_RECONCILE_MODE defaults to legacy; only the literal probe_first turns it on', () => {
    expect(loadAshbyRuntimeConfig({}).reconcileMode).toBe('legacy');
    expect(loadAshbyRuntimeConfig({ ASHBY_RECONCILE_MODE: 'probe_first' }).reconcileMode).toBe('probe_first');
    expect(loadAshbyRuntimeConfig({ ASHBY_RECONCILE_MODE: 'PROBE_FIRST' }).reconcileMode).toBe('legacy');
    expect(loadAshbyRuntimeConfig({ ASHBY_RECONCILE_MODE: 'on' }).reconcileMode).toBe('legacy');
  });

  it('probe_first rests 2 minutes unless the interval is set; legacy keeps 15 minutes', () => {
    expect(loadAshbyRuntimeConfig({}).reconcileIntervalMs).toBe(900_000);
    expect(loadAshbyRuntimeConfig({ ASHBY_RECONCILE_MODE: 'probe_first' }).reconcileIntervalMs).toBe(120_000);
    expect(loadAshbyRuntimeConfig({ ASHBY_RECONCILE_MODE: 'probe_first', ASHBY_RECONCILE_INTERVAL_MS: '900000' }).reconcileIntervalMs).toBe(900_000);
  });

  it('ASHBY_RECONCILE_RECEIPT_LOOKUP is on unless it is the literal off', () => {
    expect(loadAshbyRuntimeConfig({}).reconcileCaps.receiptLookup).toBe(true);
    expect(loadAshbyRuntimeConfig({ ASHBY_RECONCILE_RECEIPT_LOOKUP: 'off' }).reconcileCaps.receiptLookup).toBe(false);
    expect(loadAshbyRuntimeConfig({ ASHBY_RECONCILE_RECEIPT_LOOKUP: 'false' }).reconcileCaps.receiptLookup).toBe(true);
  });

  it('the per-row budget and the recovery ceiling are clamped, and the mode is read back on /health', () => {
    const rc = loadAshbyRuntimeConfig({ ASHBY_RECONCILE_HISTORY_ROW_MS: '0', ASHBY_RECONCILE_RECOVERY_MAX_ENQUEUE: '999999999' });
    expect(rc.reconcileCaps.historyRowMs).toBe(0);
    expect(rc.reconcileCaps.recoveryMaxEnqueue).toBe(100_000);
    const defaults = loadAshbyRuntimeConfig({});
    expect(defaults.reconcileCaps.historyRowMs).toBe(10_000);
    expect(defaults.reconcileCaps.recoveryMaxEnqueue).toBe(100);
    expect(describeAshbyRuntime(loadAshbyConfig({}), loadAshbyRuntimeConfig({ ASHBY_RECONCILE_MODE: 'probe_first' })).reconcileMode)
      .toBe('probe_first');
  });
});

// ── The token rule: switch, store, health (T7) ───────────────────────────────

describe('ASHBY_RECONCILE_TOKEN_RULE', () => {
  it('is final unless it is first_seen (trimmed, any case), and /health reads it back', () => {
    expect(loadAshbyRuntimeConfig({}).reconcileTokenRule).toBe('final');
    expect(loadAshbyRuntimeConfig({ ASHBY_RECONCILE_TOKEN_RULE: 'final' }).reconcileTokenRule).toBe('final');
    expect(loadAshbyRuntimeConfig({ ASHBY_RECONCILE_TOKEN_RULE: ' First_Seen ' }).reconcileTokenRule).toBe('first_seen');
    expect(loadAshbyRuntimeConfig({ ASHBY_RECONCILE_TOKEN_RULE: 'first-seen' }).reconcileTokenRule).toBe('final');
    expect(loadAshbyRuntimeConfig({ ASHBY_RECONCILE_TOKEN_RULE: 'off' }).reconcileTokenRule).toBe('final');
    expect(describeAshbyRuntime(loadAshbyConfig({}), loadAshbyRuntimeConfig({})).reconcileTokenRule).toBe('final');
    expect(describeAshbyRuntime(loadAshbyConfig({}), loadAshbyRuntimeConfig({ ASHBY_RECONCILE_TOKEN_RULE: 'first_seen' })).reconcileTokenRule)
      .toBe('first_seen');
  });

  it('the reconcile loop hands the switch to every pass, and warns when the token did not move', () => {
    const src = readFileSync(path.resolve(here, '../integrations/ashby/runtime-workers.ts'), 'utf8');
    expect(src).toMatch(/tokenRule: rc\.reconcileTokenRule \?\? 'final'/);
    expect(src).toMatch(/error_category: 'ashby_reconcile_token_not_advanced'/);
  });

  it('the checkpoint store reads pages_last_run for the probe', async () => {
    const { client, columns } = fakeClient({ row: { sync_token: 'fixture-token', status: 'idle', pages_last_run: 30 } });
    const cp = await createCheckpointStore(client).get('application.list');
    expect(columns()).toContain('pages_last_run');
    expect(cp?.pagesLastRun).toBe(30);
    const none = await createCheckpointStore(fakeClient({ row: { sync_token: null, status: 'idle' } }).client).get('application.list');
    expect(none?.pagesLastRun).toBe(0);
  });
});

describe('health: reconciliation_window_large and reconciliation_stale (T7)', () => {
  const now = Date.parse('2026-12-15T16:40:00.000Z');
  const iso = (msAgo: number) => new Date(now - msAgo).toISOString();
  const verdictOf = (backlog: BacklogView) => evaluateDegradation({ active: true, scheduler: SCHEDULER, backlog });

  it('readBacklog reads pages_last_run and last_full_sync_at, and the age of the last success', async () => {
    const b = backlogClient({ no_progress_runs: 0, last_success_at: iso(90_000), pages_last_run: 30, last_full_sync_at: '2026-12-11T18:45:00.000Z' });
    const backlog = await readBacklog(b.client, now);
    expect(b.selected()).toContain('pages_last_run');
    expect(b.selected()).toContain('last_full_sync_at');
    expect(backlog).toMatchObject({
      reconcilePagesLastRun: 30,
      reconcileLastFullSyncAt: '2026-12-11T18:45:00.000Z',
      reconcileLastSuccessAgeSec: 90,
    });
    // The production reading of 2026-12-15: degraded, window large.
    expect(verdictOf(backlog).reasons).toEqual(['reconciliation_window_large']);
    // Nothing read: no reason, no age.
    const empty = await readBacklog(backlogClient({ no_progress_runs: 0 }).client, now);
    expect(empty).toMatchObject({ reconcilePagesLastRun: 0, reconcileLastFullSyncAt: null, reconcileLastSuccessAgeSec: null });
    expect(verdictOf(empty).reasons).toEqual([]);
  });

  it('window large: 20 pages incremental degrades; 20 pages from a full sweep and 19 pages do not', () => {
    const lastSuccessAt = iso(60_000);
    const incremental = { ...BASE_BACKLOG, reconcileLastSuccessAt: lastSuccessAt, reconcileLastSuccessAgeSec: 60 };
    expect(verdictOf({ ...incremental, reconcilePagesLastRun: 20, reconcileLastFullSyncAt: null }).reasons)
      .toEqual(['reconciliation_window_large']);
    expect(verdictOf({ ...incremental, reconcilePagesLastRun: 20, reconcileLastFullSyncAt: iso(5 * 86_400_000) }).reasons)
      .toEqual(['reconciliation_window_large']);
    // A full sweep writes last_full_sync_at and last_success_at with the same instant.
    expect(verdictOf({ ...incremental, reconcilePagesLastRun: 20, reconcileLastFullSyncAt: lastSuccessAt }).reasons).toEqual([]);
    expect(verdictOf({ ...incremental, reconcilePagesLastRun: 19, reconcileLastFullSyncAt: null }).reasons).toEqual([]);
    // No drained run at all: nothing to call large.
    expect(verdictOf({ ...BASE_BACKLOG, reconcilePagesLastRun: 50 }).reasons).toEqual([]);
    // An older backlog without the fields degrades on nothing new.
    expect(verdictOf(BASE_BACKLOG).reasons).toEqual([]);
  });

  it('stale: strictly more than 7 hours since the last drained pass; unknown is not stale', () => {
    const at = (sec: number) => ({ ...BASE_BACKLOG, reconcileLastSuccessAt: iso(sec * 1000), reconcileLastSuccessAgeSec: sec });
    expect(DEGRADE_THRESHOLDS.reconcileStaleAfterSec).toBe(25_200);
    expect(verdictOf(at(25_200)).reasons).toEqual([]);
    expect(verdictOf(at(25_201)).reasons).toEqual(['reconciliation_stale']);
    expect(verdictOf({ ...BASE_BACKLOG, reconcileLastSuccessAgeSec: null }).reasons).toEqual([]);
    // Not active: idle, never stale.
    expect(evaluateDegradation({ active: false, scheduler: SCHEDULER, backlog: at(99_999) })).toEqual({ status: 'idle', reasons: [] });
  });

  it('stale scales with the reconcile interval: two intervals when that is longer than 7 hours', () => {
    const at = (sec: number) => ({ ...BASE_BACKLOG, reconcileLastSuccessAt: iso(sec * 1000), reconcileLastSuccessAgeSec: sec });
    const withInterval = (sec: number, reconcileIntervalMs?: number) =>
      evaluateDegradation({ active: true, scheduler: SCHEDULER, backlog: at(sec), reconcileIntervalMs }).reasons;
    // The floor: the legacy default (15 min) and probe_first (2 min) keep 7 hours.
    expect(reconcileStaleAfterSec()).toBe(25_200);
    expect(reconcileStaleAfterSec(900_000)).toBe(25_200);
    expect(reconcileStaleAfterSec(120_000)).toBe(25_200);
    expect(withInterval(25_201, 900_000)).toEqual(['reconciliation_stale']);
    // A legacy cadence of 8 hours: 9 hours between passes is normal, 16 h + 1 s is a dead loop.
    expect(reconcileStaleAfterSec(8 * 3_600_000)).toBe(57_600);
    expect(withInterval(9 * 3600, 8 * 3_600_000)).toEqual([]);
    expect(withInterval(57_600, 8 * 3_600_000)).toEqual([]);
    expect(withInterval(57_601, 8 * 3_600_000)).toEqual(['reconciliation_stale']);
    // The longest interval (24 hours): 47 hours is not stale.
    expect(withInterval(47 * 3600, 86_400_000)).toEqual([]);
    // Nonsense in, the floor out.
    expect(reconcileStaleAfterSec(Number.NaN)).toBe(25_200);
    expect(reconcileStaleAfterSec(-1)).toBe(25_200);
  });

  it('readBacklog turns a last success 7 h + 1 s old into reconciliation_stale', async () => {
    const backlog = await readBacklog(backlogClient({ no_progress_runs: 0, last_success_at: iso(25_201_000), pages_last_run: 1 }).client, now);
    expect(backlog.reconcileLastSuccessAgeSec).toBe(25_201);
    expect(verdictOf(backlog)).toEqual({ status: 'degraded', reasons: ['reconciliation_stale'] });
  });
});
