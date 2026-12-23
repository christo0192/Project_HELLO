/**
 * lib/ta-priority/runtime.ts — the "TA priority agent": a background pass that ranks TA-pending candidates
 * for manual review (M058, migration 0244). Logger name `ta-priority-agent`.
 *
 * SWITCH. TA_PRIORITY_ENABLED (config.ts), off by default. Off: `createTaPriorityRuntime` returns null: no
 * scheduler, no timer, no database call. It is also read again on every tick.
 *
 * PACING (ruling M1). One loop on the shared scheduler. Under SCHEDULER_INTERVAL_MODE=legacy every loop
 * really ticks every 30 to 60 s, so the runtime throttles itself: a tick less than TA_PRIORITY_MIN_GAP_MS
 * (10 minutes) after the last pass started, or in the first 120 s after the runtime was built, returns at
 * once without any database call. One pass at a time per process. A pass past its 60 s deadline is
 * abandoned and writes nothing.
 *
 * CPU GUARD (ruling minor 11). The pass is skipped while the resume scanner defers jobs for lack of CPU,
 * using the Ashby progress worker's own read (imported, not copied), at most MAX_SCANNER_SKIPS (5) times in
 * a row on one machine; the next pass then runs anyway.
 *
 * ONE PASS.
 *   1. candidate_ta_priority_inputs(validated job ids, 20000). `truncated`: log and stop.
 *   2. Eligibility per row (eligibility.ts); every row goes into `seen`.
 *   3. Band each role's applicable candidates (banding.ts), all TA decisions included.
 *   4. TA decisions through the existing loadTaDecisions; a failed read stops the pass, nothing written.
 *   5. rows = every applicable candidate whose decision is pending (frozen rows too: their shown band keeps
 *      moving if they return to pending); left = a stored, not yet frozen row whose candidate's decision is
 *      no longer pending (accepted / rejected / untracked).
 *   6. One candidate_ta_priority_store call (split by candidate id order when an array would pass 5000).
 *   7. Counts only in the log: never an id, a name or a score.
 *
 * NO LEASE, on purpose: the pass is deterministic over the same inputs and the store is idempotent and
 * serialised by an advisory lock, so two machines compute the same bands and the second write is a no-op.
 * A lost pass leaves the previous rows, which the next pass repairs.
 *
 * WHAT IT NEVER DOES. Write anything but candidate_ta_priorities (through the store), call Ashby, or change a
 * status, stage, verdict, scorecard or any other candidate data. Nothing reads the tag to make a decision.
 */
import type { SupabaseClient } from '@supabase/supabase-js';
import { createLoopScheduler, type LoopSchedulerHandle } from '../scheduler.js';
import { createLogger } from '../logger.js';
import { supabase } from '../supabase.js';
import { loadTaDecisions, type TaDecision } from '../candidate-ta-decision.js';
import { createProgressStore, MAX_SCANNER_SKIPS } from '../../integrations/ashby/progress-worker.js';
import { loadTaPriorityConfig, isTaPriorityEnabled, type TaPriorityConfig } from './config.js';
import { TA_PRIORITY_MODEL_V1, type TaPriorityModel } from './model.js';
import { evaluateTaPriority, type NotApplicableReason } from './eligibility.js';
import { bandRole, rankValue, type Band, type BandResult, type BandVersion } from './banding.js';
import {
  emptyStoreCounts,
  loadTaPriorityInputs,
  storeTaPriorities,
  STORE_COUNT_KEYS,
  TA_PRIORITY_INPUT_LIMIT,
  TA_PRIORITY_STORE_MAX,
  TaPriorityRpcError,
  type TaPriorityInputRow,
  type TaPriorityInputs,
  type TaPriorityLeft,
  type TaPriorityRowWrite,
  type TaPrioritySeen,
  type TaPriorityStoreCounts,
  type TaPriorityRpcClient,
} from './rpc.js';

/** The least time between the starts of two passes on one machine. */
export const TA_PRIORITY_MIN_GAP_MS = 600_000;
/** No pass in the first two minutes after the runtime is built (clear of boot). */
export const TA_PRIORITY_FIRST_PASS_DELAY_MS = 120_000;
/** A pass that has not reached its store by then is abandoned and writes nothing. */
export const TA_PRIORITY_PASS_DEADLINE_MS = 60_000;
/** The scheduler interval (the self-throttle above is what holds the cadence). */
export const TA_PRIORITY_INTERVAL_MS = 600_000;

const logger = createLogger('ta-priority-agent');

/** The logger keeps a category to 64 safe characters: counts are split over as many lines as needed. */
const CATEGORY_MAX = 64;

type Logger = Pick<ReturnType<typeof createLogger>, 'info' | 'warn'>;

/** Logs `key:value` pairs under one error_type, packed into categories of at most 64 characters. */
export function logCounts(log: Logger, type: string, entries: ReadonlyArray<readonly [string, number]>): void {
  const parts: string[] = [];
  let current = '';
  for (const [key, value] of entries) {
    const piece = `${key}:${Math.max(0, Math.trunc(Number.isFinite(value) ? value : 0))}`;
    if (current === '') current = piece;
    else if (current.length + 1 + piece.length <= CATEGORY_MAX) current = `${current}:${piece}`;
    else {
      parts.push(current);
      current = piece;
    }
  }
  if (current !== '') parts.push(current);
  for (const category of parts) log.info('unknown_event', { error_type: type, error_category: category });
}

export interface TaPriorityRuntimeOptions {
  client?: TaPriorityRpcClient;
  config?: TaPriorityConfig;
  /** Read at every tick (default: the environment). */
  enabled?: () => boolean;
  /** The scanner-pressure read (default: the Ashby progress worker's). */
  scannerBusy?: () => Promise<boolean>;
  /** The TA decisions by session (default: loadTaDecisions over the same client). */
  loadDecisions?: (sessionIds: readonly string[]) => Promise<Map<string, TaDecision> | null>;
  model?: TaPriorityModel;
  now?: () => number;
  /** Test seam for the deadline timer. */
  setDeadline?: (fn: () => void, ms: number) => { cancel(): void };
  passDeadlineMs?: number;
  logger?: Logger;
  scheduler?: {
    setTimer?: (fn: () => void, ms: number) => { unref?: () => void };
    clearTimer?: (handle: unknown) => void;
    random?: () => number;
    now?: () => number;
  };
}

export type TaPriorityTickSkip = 'disabled' | 'warming_up' | 'too_soon' | 'in_flight' | 'scanner_busy';

export interface TaPriorityPassOutcome {
  /** Why no pass ran, or null when one ran (successfully or not). */
  skipped: TaPriorityTickSkip | null;
  /** The stage that failed, or null. */
  failed: 'inputs' | 'ta_read' | 'store' | 'deadline' | 'truncated' | null;
  wrote: boolean;
  counts: TaPriorityStoreCounts;
}

export interface TaPriorityRuntimeHandle {
  scheduler: LoopSchedulerHandle;
  /** One scheduler tick: throttle, guard, then a pass. True when the pass wrote something. */
  tick(): Promise<boolean>;
  /** The same as tick, with the outcome (tests). */
  tickOutcome(): Promise<TaPriorityPassOutcome>;
  stop(): Promise<void>;
}

interface Evaluated {
  row: TaPriorityInputRow;
  score: number;
  scoredKeys: number;
  unscored: number;
}

class PassAbandoned extends Error {}

function decisionOf(row: TaPriorityInputRow, decisions: ReadonlyMap<string, TaDecision>): TaDecision | 'untracked' {
  return row.session_id ? decisions.get(row.session_id) ?? 'untracked' : 'untracked';
}

/** Splits the pass's entries by candidate id order so no array of one store call passes the cap. */
export function splitForStore(
  seen: readonly TaPrioritySeen[],
  rows: readonly TaPriorityRowWrite[],
  left: readonly TaPriorityLeft[],
  max: number = TA_PRIORITY_STORE_MAX,
): Array<{ seen: TaPrioritySeen[]; rows: TaPriorityRowWrite[]; left: TaPriorityLeft[] }> {
  const ids = [...new Set(seen.map((s) => s.candidate_id))].sort();
  if (ids.length <= max) return [{ seen: [...seen], rows: [...rows], left: [...left] }];
  const out: Array<{ seen: TaPrioritySeen[]; rows: TaPriorityRowWrite[]; left: TaPriorityLeft[] }> = [];
  for (let i = 0; i < ids.length; i += max) {
    const part = new Set(ids.slice(i, i + max));
    out.push({
      seen: seen.filter((s) => part.has(s.candidate_id)),
      rows: rows.filter((r) => part.has(r.candidate_id)),
      left: left.filter((l) => part.has(l.candidate_id)),
    });
  }
  return out;
}

export function createTaPriorityRuntime(options: TaPriorityRuntimeOptions = {}): TaPriorityRuntimeHandle | null {
  const enabled = options.enabled ?? (() => isTaPriorityEnabled());
  if (!enabled()) return null;

  const config = options.config ?? loadTaPriorityConfig();
  const model = options.model ?? TA_PRIORITY_MODEL_V1;
  const log = options.logger ?? logger;
  const now = options.now ?? Date.now;
  const client = options.client ?? (supabase as unknown as TaPriorityRpcClient);
  const progressStore = options.scannerBusy ? null : createProgressStore(supabase as unknown as SupabaseClient);
  const scannerBusy = options.scannerBusy ?? (() => (progressStore as NonNullable<typeof progressStore>).scannerBusy());
  const loadDecisions = options.loadDecisions ?? ((ids: readonly string[]) => loadTaDecisions(client, ids, 'ta_priority_ta_read'));
  const deadlineMs = options.passDeadlineMs ?? TA_PRIORITY_PASS_DEADLINE_MS;
  const setDeadline = options.setDeadline ?? ((fn: () => void, ms: number) => {
    const t = setTimeout(fn, ms);
    (t as { unref?: () => void }).unref?.();
    return { cancel: () => clearTimeout(t) };
  });

  const createdAt = now();
  let lastPassStartedAt: number | null = null;
  let inFlight: Promise<TaPriorityPassOutcome> | null = null;
  let scannerSkips = 0;

  // Count only: the allowlist and how many configured ids were not used (malformed, capped, not validated).
  logCounts(log, 'ta_priority_config', [['jobs', config.jobIds.length], ['dropped_ids', config.dropped]]);

  const outcome = (o: Partial<TaPriorityPassOutcome>): TaPriorityPassOutcome => ({
    skipped: null, failed: null, wrote: false, counts: emptyStoreCounts(), ...o,
  });

  const runPass = async (isAbandoned: () => boolean): Promise<TaPriorityPassOutcome> => {
    const started = now();
    if (config.jobIds.length === 0) return outcome({});

    let inputs: TaPriorityInputs;
    try {
      inputs = await loadTaPriorityInputs(client, config.jobIds, TA_PRIORITY_INPUT_LIMIT);
    } catch {
      log.warn('db_error', { error_category: 'ta_priority_pass_failed', error_type: 'inputs' });
      return outcome({ failed: 'inputs' });
    }
    if (isAbandoned()) throw new PassAbandoned();
    if (inputs.truncated) {
      logCounts(log, 'ta_priority_pass_truncated', [['roles', inputs.roles.length], ['limit', TA_PRIORITY_INPUT_LIMIT]]);
      return outcome({ failed: 'truncated' });
    }

    // 2. Eligibility.
    const seen: TaPrioritySeen[] = [];
    const applicable: Evaluated[] = [];
    const reasons = new Map<NotApplicableReason, number>();
    for (const row of inputs.rows) {
      seen.push({ candidate_id: row.candidate_id, assessment_id: row.assessment_id });
      const e = evaluateTaPriority(row, model);
      if (!e.applicable) {
        reasons.set(e.reason, (reasons.get(e.reason) ?? 0) + 1);
        continue;
      }
      applicable.push({ row, score: e.score, scoredKeys: e.usedKeys.length, unscored: e.notScored.length });
    }

    // 3. Banding, per role, every version of the role at once (pooling needs them all).
    const byRole = new Map<string, Map<string, BandVersion>>();
    for (const a of applicable) {
      const versionId = a.row.scorecard_version_id as string;
      let versions = byRole.get(a.row.role_id);
      if (!versions) byRole.set(a.row.role_id, (versions = new Map()));
      let version = versions.get(versionId);
      if (!version) versions.set(versionId, (version = { versionId, versionNo: a.row.scorecard_version_no, members: [] }));
      version.members.push({
        key: a.row.candidate_id,
        score: a.score,
        stored: a.row.stored ? { band: a.row.stored.band, basis: a.row.stored.basis } : null,
      });
    }
    const bands = new Map<string, BandResult>();
    const groupBasis = { relative: 0, pooled: 0, fixed: 0 };
    for (const versions of byRole.values()) {
      const result = bandRole([...versions.values()], model);
      for (const version of versions.values()) {
        const first = result.get(version.members[0].key);
        if (first) groupBasis[first.basis] += 1;
      }
      for (const [key, value] of result) bands.set(key, value);
    }

    // 4. TA decisions (the sessions of every applicable row and of every stored row).
    const sessionIds = inputs.rows
      .filter((r) => r.session_id && (r.stored || bands.has(r.candidate_id)))
      .map((r) => r.session_id as string);
    const decisions = await loadDecisions(sessionIds);
    if (decisions === null) {
      log.warn('db_error', { error_category: 'ta_priority_pass_failed', error_type: 'ta_read' });
      return outcome({ failed: 'ta_read' });
    }
    if (isAbandoned()) throw new PassAbandoned();

    // 5. What to write.
    const rows: TaPriorityRowWrite[] = [];
    const left: TaPriorityLeft[] = [];
    const ref = { high: 0, medium: 0, low: 0 } as Record<Band, number>;
    const pending = { high: 0, medium: 0, low: 0 } as Record<Band, number>;
    const byUnscored = new Map<string, number>();
    for (const b of bands.values()) ref[b.band] += 1;
    for (const a of applicable) {
      const b = bands.get(a.row.candidate_id);
      if (!b || decisionOf(a.row, decisions) !== 'pending') continue;
      pending[b.band] += 1;
      const k = `u${a.unscored}_${b.band}`;
      byUnscored.set(k, (byUnscored.get(k) ?? 0) + 1);
      rows.push({
        candidate_id: a.row.candidate_id,
        assessment_id: a.row.assessment_id,
        session_id: a.row.session_id,
        role_id: a.row.role_id,
        scorecard_version_id: a.row.scorecard_version_id as string,
        raw_score: rankValue(a.score) / 10000,
        scored_keys: a.scoredKeys,
        band: b.band,
        band_basis: b.basis,
        percentile: b.percentile,
        reference_size: b.referenceSize,
      });
    }
    for (const row of inputs.rows) {
      if (!row.stored || row.stored.left) continue;
      const decision = decisionOf(row, decisions);
      if (decision === 'pending') continue;
      left.push({ candidate_id: row.candidate_id, assessment_id: row.assessment_id, left_as: decision });
    }

    // 6. Store (split by candidate id order past 5000 entries in one array).
    const counts = emptyStoreCounts();
    try {
      for (const part of splitForStore(seen, rows, left)) {
        if (isAbandoned() || now() - started > deadlineMs) throw new PassAbandoned();
        const c = await storeTaPriorities(client, model.version, part.seen, part.rows, part.left);
        for (const key of STORE_COUNT_KEYS) counts[key] += c[key];
      }
    } catch (err) {
      if (err instanceof PassAbandoned) throw err;
      log.warn('db_error', { error_category: 'ta_priority_pass_failed', error_type: err instanceof TaPriorityRpcError ? err.stage : 'store' });
      return outcome({ failed: 'store', counts });
    }

    // 7. Counts only.
    const tooFew = reasons.get('too_few_scored') ?? 0;
    const notApplicable = [...reasons.values()].reduce((n, v) => n + v, 0) - tooFew;
    logCounts(log, 'ta_priority_pass', [
      ['roles', inputs.roles.length], ['inputs', inputs.rows.length], ['applicable', applicable.length],
      ['not_applicable', notApplicable], ['too_few_scored', tooFew], ['pending', rows.length],
      ['groups_relative', groupBasis.relative], ['groups_pooled', groupBasis.pooled], ['groups_fixed', groupBasis.fixed],
      ['duration_ms', now() - started],
    ]);
    logCounts(log, 'ta_priority_pass_store', STORE_COUNT_KEYS.map((k) => [k, counts[k]] as const));
    logCounts(log, 'ta_priority_pass_bands', [
      ['band_high', pending.high], ['band_medium', pending.medium], ['band_low', pending.low],
      ['ref_high', ref.high], ['ref_medium', ref.medium], ['ref_low', ref.low],
    ]);
    if (byUnscored.size > 0) {
      logCounts(log, 'ta_priority_band_by_unscored', [...byUnscored.entries()].sort(([a], [b]) => a.localeCompare(b)));
    }
    const wrote = counts.inserted + counts.updated + counts.superseded + counts.left > 0;
    return outcome({ wrote, counts });
  };

  const tickOutcome = async (): Promise<TaPriorityPassOutcome> => {
    if (!enabled()) return outcome({ skipped: 'disabled' });
    const t = now();
    if (t - createdAt < TA_PRIORITY_FIRST_PASS_DELAY_MS) return outcome({ skipped: 'warming_up' });
    if (lastPassStartedAt !== null && t - lastPassStartedAt < TA_PRIORITY_MIN_GAP_MS) return outcome({ skipped: 'too_soon' });
    if (inFlight) return outcome({ skipped: 'in_flight' });

    let busy = false;
    try {
      busy = await scannerBusy();
    } catch {
      busy = false; // The guard is best effort: a failed read never blocks the pass.
    }
    if (busy && scannerSkips < MAX_SCANNER_SKIPS) {
      scannerSkips += 1;
      logCounts(log, 'ta_priority_pass_skipped', [['scanner_busy', scannerSkips]]);
      return outcome({ skipped: 'scanner_busy' });
    }
    scannerSkips = 0;
    lastPassStartedAt = now();

    let abandoned = false;
    const deadline = setDeadline(() => { abandoned = true; }, deadlineMs);
    const pass = runPass(() => abandoned).catch((err) => {
      if (err instanceof PassAbandoned) {
        log.warn('db_error', { error_category: 'ta_priority_pass_failed', error_type: 'deadline' });
        return outcome({ failed: 'deadline' });
      }
      log.warn('db_error', { error_category: 'ta_priority_pass_failed', error_type: 'unexpected' });
      return outcome({ failed: 'store' });
    });
    inFlight = pass;
    try {
      return await pass;
    } finally {
      deadline.cancel();
      inFlight = null;
    }
  };

  const tick = async (): Promise<boolean> => (await tickOutcome()).wrote;

  const scheduler = createLoopScheduler({
    ...(options.scheduler ?? {}),
    metricPrefix: 'ta_priority',
    loops: [{ name: 'ta-priority-pass', intervalMs: TA_PRIORITY_INTERVAL_MS, tick }],
  });

  return {
    scheduler,
    tick,
    tickOutcome,
    async stop(): Promise<void> {
      await scheduler.stop();
      if (inFlight) await inFlight;
    },
  };
}
