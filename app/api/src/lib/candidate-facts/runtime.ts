/**
 * lib/candidate-facts/runtime.ts — the Candidates list read model's background work (M045 S9).
 *
 * Built and started the way lib/funnel/runtime.ts is (its own gate, its own try/catch in
 * index.ts). With CANDIDATE_LIST_MODE at its default (`legacy`) `createCandidateFactsRuntime`
 * returns null: no scheduler, no timer, no database call.
 *
 * Two loops on the existing scheduler:
 *   candidate-facts-refresh  claims up to 200 marks, computes their facts with the legacy list's
 *                            code and applies them. Every 2 s while it finds work; idle, the
 *                            scheduler's back-off stretches it to its 60 s ceiling (one empty claim
 *                            a minute per machine). Claims use SKIP LOCKED and a lease, so any number
 *                            of machines share the work without doing it twice.
 *   candidate-facts-drift    wakes every 5 minutes; when a full pass is due (hourly, and once soon
 *                            after start) it walks every candidate in ranges of 2,000 through
 *                            candidate_list_drift (re-stamp, mark what drifted), at most 20 s per tick,
 *                            resuming by cursor, then rebuilds the cube. Logs counts only:
 *                            `candidate_facts_drift` checked / drifted / unmarked / cube fixes.
 *                            `unmarked` > 0 after the first week is a defect to chase (design 3m).
 *
 * WAKE HOOK (slice S3). The wake bus does not exist yet. When it does, writes to the source tables
 * call `wake('candidate-facts')` and the hook below runs the refresh loop at once; until then the
 * 2 s cadence while busy, the 60 s idle ceiling and the read repair of every list read cover it.
 *
 * M045 S12: a third loop, `impact-facts-refresh`, the Business impact read model's lane, present only
 * when IMPACT_SOURCE is `facts` (and then the runtime is built even if CANDIDATE_LIST_MODE is
 * `legacy`, with only that loop). See lib/impact-facts/refresher.ts.
 */
import type { SupabaseClient } from '@supabase/supabase-js';
import { createLoopScheduler, type LoopSchedulerHandle } from '../scheduler.js';
import { createLogger } from '../logger.js';
import { supabase } from '../supabase.js';
import { factsVersion, loadCandidateFactsConfig, type CandidateFactsConfig } from './config.js';
import { createCandidateFactsStore, type CandidateFactsStore } from './store.js';
import { refreshOnce, type RefresherDeps } from './refresher.js';
import type { ComputeResult } from './compute.js';
// M045 S12: the Business impact read model's lane runs on this scheduler (IMPACT_SOURCE=facts only).
import { loadImpactFactsConfig, type ImpactFactsConfig } from '../impact-facts/config.js';
import type { ImpactFactsStore } from '../impact-facts/store.js';
import { createImpactFactsLane } from '../impact-facts/refresher.js';
import { createImpactFactsShared, sharedImpactFacts } from '../impact-facts/gate.js';

export interface CandidateFactsRuntimeOptions {
  client?: SupabaseClient;
  store?: CandidateFactsStore;
  config?: CandidateFactsConfig;
  compute?: (ids: readonly string[]) => Promise<ComputeResult>;
  /** M045 S12: the impact lane's switch and its store (tests inject both). */
  impactConfig?: ImpactFactsConfig;
  impactStore?: ImpactFactsStore;
  /** Test seams for the scheduler. */
  scheduler?: {
    setTimer?: (fn: () => void, ms: number) => { unref?: () => void };
    clearTimer?: (handle: unknown) => void;
    random?: () => number;
    now?: () => number;
  };
  now?: () => number;
}

export interface DriftPassState {
  cursor: string | null;
  checked: number;
  drifted: number;
  unmarked: number;
  marked: number;
}

export interface CandidateFactsRuntimeHandle {
  scheduler: LoopSchedulerHandle;
  /** One refresh pass (tests and the wake hook). */
  refreshTick(): Promise<boolean>;
  /** One drift tick (tests). */
  driftTick(): Promise<boolean>;
  /** M045 S12: one impact lane tick (tests); null when IMPACT_SOURCE is not `facts`. */
  impactTick: (() => Promise<boolean>) | null;
  stop(): Promise<void>;
}

const logger = createLogger('candidate-facts');

/**
 * WAKE HOOK for slice S3's wake bus: `wake('candidate-facts')` will call this. Until the bus exists
 * nothing calls it; the runtime registers its refresh tick here when it starts.
 */
let wakeTarget: (() => void) | null = null;
export function wakeCandidateFacts(): void {
  wakeTarget?.();
}

export function createCandidateFactsRuntime(options: CandidateFactsRuntimeOptions = {}): CandidateFactsRuntimeHandle | null {
  const config = options.config ?? loadCandidateFactsConfig();
  // M045 S12: the impact lane runs only with IMPACT_SOURCE=facts; with both switches at their
  // defaults nothing is constructed (no scheduler, no timer, no database call).
  const impactConfig = options.impactConfig ?? loadImpactFactsConfig();
  const listOn = config.mode !== 'legacy';
  const impactOn = impactConfig.source === 'facts';
  if (!listOn && !impactOn) return null;

  const store = options.store ?? createCandidateFactsStore(options.client ?? (supabase as unknown as SupabaseClient));
  const now = options.now ?? Date.now;
  const deps: RefresherDeps = {
    store,
    version: () => factsVersion(),
    compute: options.compute,
    leaseSeconds: config.leaseSeconds,
  };

  const refreshTick = async (): Promise<boolean> => {
    const outcome = await refreshOnce(deps, { limit: config.batchSize });
    return outcome.claimed > 0 && !outcome.failed;
  };

  // The drift pass in progress (null between passes) and when the last one finished.
  let pass: DriftPassState | null = null;
  let lastPassDoneAt: number | null = null;

  const driftTick = async (): Promise<boolean> => {
    const started = now();
    let current = pass;
    if (current === null) {
      if (lastPassDoneAt !== null && started - lastPassDoneAt < config.driftEveryMs) return false;
      current = { cursor: null, checked: 0, drifted: 0, unmarked: 0, marked: 0 };
      pass = current;
    }
    try {
      const version = factsVersion();
      while (now() - started < config.driftTickBudgetMs) {
        const r = await store.drift(current.cursor, config.driftRange, version);
        current.checked += r.checked;
        current.drifted += r.drifted;
        current.unmarked += r.drifted_unmarked;
        current.marked += r.marked;
        current.cursor = r.next_after;
        if (current.cursor === null) {
          let cubeFixed = -1;
          try {
            cubeFixed = await store.cubeRebuild();
          } catch {
            logger.warn('unknown_event', { error_category: 'candidate_facts_drift', error_type: 'cube_rebuild_failed' });
          }
          logger.info('unknown_event', {
            error_type: 'candidate_facts_drift',
            error_category: `checked:${current.checked}:drifted:${current.drifted}:unmarked:${current.unmarked}:cube:${cubeFixed}`,
          });
          pass = null;
          lastPassDoneAt = now();
          return true;
        }
      }
      return true;
    } catch {
      // The pass resumes from its cursor on the next tick.
      logger.warn('unknown_event', { error_category: 'candidate_facts_drift', error_type: 'drift_failed' });
      return false;
    }
  };

  // M045 S12: the impact lane. The refresh runs in SQL (impact_facts_claim + _apply, single-flight),
  // so the lane only paces it: every 2 s while it finds work, idle at most one request per 5 minutes,
  // the drift check hourly, and nothing at all while the database is not fully armed.
  // The lane asks nothing while the database is not fully armed (the process's shared armed cache).
  const impactShared = !impactOn ? null : options.impactStore
    ? createImpactFactsShared(options.impactStore, impactConfig)
    : sharedImpactFacts(options.client ?? (supabase as unknown as SupabaseClient));
  const impactTick = impactShared
    ? createImpactFactsLane(impactShared.store, impactShared.armed, {
      maxLinks: impactConfig.maxLinks,
      leaseSeconds: impactConfig.leaseSeconds,
      idleCheckMs: impactConfig.idleCheckMs,
      driftEveryMs: impactConfig.driftEveryMs,
      driftLimit: impactConfig.driftLimit,
      now,
    })
    : null;

  const scheduler = createLoopScheduler({
    ...(options.scheduler ?? {}),
    metricPrefix: 'candidate_facts',
    loops: [
      ...(listOn ? [ // M045 S12: the list loops run only when the list read model is on.
        { name: 'candidate-facts-refresh', intervalMs: config.refreshIntervalMs, tick: refreshTick },
        { name: 'candidate-facts-drift', intervalMs: config.driftTickMs, tick: driftTick },
      ] : []),
      ...(impactTick ? [{ name: 'impact-facts-refresh', intervalMs: impactConfig.refreshIntervalMs, tick: impactTick }] : []),
    ],
  });

  let inFlight: Promise<boolean> | null = null;
  wakeTarget = listOn ? () => { // M045 S12: no list wake when only the impact lane runs.
    // Single-flight beside the loop's own tick; the claim's SKIP LOCKED keeps the two apart anyway.
    if (inFlight) return;
    inFlight = refreshTick().catch(() => false).finally(() => { inFlight = null; });
  } : null;

  return {
    scheduler,
    refreshTick,
    driftTick,
    impactTick,
    async stop(): Promise<void> {
      wakeTarget = null;
      await scheduler.stop();
      if (inFlight) await inFlight;
    },
  };
}
