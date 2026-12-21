/**
 * Ask Hiku's own review (M047 S5): the part of the Hiku runtime that owns the reviewer queue.
 *
 * Active only when HIKU_REVIEWS_ENABLED is on AND the engine is `continuous` (the review tools exist only
 * there). It builds the review service over the real database and queue, one queue runner for `hiku.review`
 * jobs (concurrency HIKU_REVIEW_CONCURRENCY, 1 or 2) driven by one scheduler loop of the Hiku runtime, and the
 * pieces the runtime needs: the tool deps, the loop, the day's review spend for the chat's global budget figure,
 * and a stop. Nothing here is built when the switch is off.
 */

import type { SupabaseClient } from '@supabase/supabase-js';
import { Queue } from '../../queue/index.js';
import { PgAdapter } from '../../queue/pg-adapter.js';
import { createQueueRunner, type QueueRunnerHandle } from '../../queue/runner.js';
import type { HikuConfig } from '../config.js';
import type { HikuModelDriver } from '../driver.js';
import { loadReviewerPrompt, type ReviewerPrompt } from './prompt.js';
import type { HikuBudgetUsage, HikuStore } from '../store.js';
import { asReviewPayload, REVIEW_JOB_MAX_ATTEMPTS, REVIEW_QUEUE_NAME, ReviewService, type ReviewJobPayload } from './job.js';
import { createSupabaseReviewLoader, type ReviewLoader } from './load.js';
import { createSupabaseReviewDb, type ReviewDb } from './store.js';

export type ReviewQueue = Pick<Queue, 'enqueue' | 'claim' | 'completeClaim' | 'failClaim' | 'heartbeat' | 'deferClaim' | 'reclaimExpired'>;

export interface ReviewPartDeps {
  config: HikuConfig;
  store: Pick<HikuStore, 'getRuntimeState' | 'recordObservation'>;
  driver: HikuModelDriver;
  clock: () => number;
  machineId: string;
  supabase?: SupabaseClient;
  log: (event: string, fields?: { code?: string }) => void;
  /** Test seams (production builds the real ones from the client). */
  makeDb?: () => ReviewDb;
  makeLoader?: () => ReviewLoader;
  makeQueue?: () => ReviewQueue;
  prompt?: ReviewerPrompt;
}

export interface HikuReviewPart {
  readonly active: boolean;
  service(): ReviewService | null;
  /** The deps `createHikuToolSet` takes for the review tools, or undefined (no tools). */
  toolDeps(): { service: ReviewService; showVerdict: () => boolean } | undefined;
  /** The scheduler loop, or null when inactive. */
  loop(): { name: string; intervalMs: number; idleCeilingMs: number; tick: () => Promise<boolean> } | null;
  /** The chat's budget figures with the day's review spend added to the global cost. */
  withReviewSpend(usage: HikuBudgetUsage): Promise<HikuBudgetUsage>;
  /** Called by the runtime once its scheduler exists, so a queued review starts without waiting a poll. */
  setWake(wake: () => void): void;
  stop(): Promise<void>;
}

const RECLAIM_EVERY_MS = 60_000;
const LEASE_SECONDS = 150;

export function createReviewPart(deps: ReviewPartDeps): HikuReviewPart {
  const { config } = deps;
  if (!config.capabilities.reviews || config.engine !== 'continuous') {
    return { active: false, service: () => null, toolDeps: () => undefined, loop: () => null, withReviewSpend: async (u) => u, setWake: () => undefined, stop: async () => undefined };
  }
  const need = (): SupabaseClient => {
    if (!deps.supabase) throw new Error('hiku_supabase_client_missing');
    return deps.supabase;
  };
  let db: ReviewDb | null = null;
  const realDb = (): ReviewDb => (db ??= deps.makeDb ? deps.makeDb() : createSupabaseReviewDb(need()));
  let loader: ReviewLoader | null = null;
  const realLoader = (): ReviewLoader => (loader ??= deps.makeLoader ? deps.makeLoader() : createSupabaseReviewLoader(need()));
  let queue: ReviewQueue | null = null;
  const realQueue = (): ReviewQueue => (queue ??= deps.makeQueue ? deps.makeQueue() : new Queue(new PgAdapter(need() as never), { defaultMaxAttempts: REVIEW_JOB_MAX_ATTEMPTS }));
  let wake: () => void = () => undefined;

  const prompt = deps.prompt ?? loadReviewerPrompt();
  const service = new ReviewService({
    config,
    clock: deps.clock,
    loader: { precheck: (ids) => realLoader().precheck(ids), load: (id) => realLoader().load(id) },
    db: {
      current: (ids) => realDb().current(ids),
      ofRun: (id) => realDb().ofRun(id),
      store: (r, c) => realDb().store(r, c),
      createRun: (i) => realDb().createRun(i),
      getRun: (id) => realDb().getRun(id),
      setRunStatus: (id, s) => realDb().setRunStatus(id, s),
      addRunCost: (id, usd) => realDb().addRunCost(id, usd),
      spendSince: (iso) => realDb().spendSince(iso),
    },
    enqueue: async (payload, options) => {
      await realQueue().enqueue(REVIEW_QUEUE_NAME, payload, options);
      wake();
    },
    driver: deps.driver,
    prompt,
    model: config.model,
    effort: config.effort,
    runtimeState: () => deps.store.getRuntimeState(),
    observe: (o) => deps.store.recordObservation(o),
    log: deps.log,
  });

  let runner: QueueRunnerHandle | null = null;
  const realRunner = (): QueueRunnerHandle =>
    (runner ??= createQueueRunner({
      queue: realQueue(),
      handlers: {
        [REVIEW_QUEUE_NAME]: async (job) => {
          const payload = asReviewPayload(job.payload) as ReviewJobPayload | null;
          if (!payload) throw new Error('review_bad_payload');
          return service.handle(payload);
        },
      },
      owner: `hiku-review-${deps.machineId}`.slice(0, 60),
      leaseSeconds: LEASE_SECONDS,
      concurrency: config.reviews.concurrency,
      pollMs: 5_000,
      now: deps.clock,
    }));
  let lastReclaim = 0;

  return {
    active: true,
    service: () => service,
    toolDeps: () => ({ service, showVerdict: () => config.reviews.showVerdict }),
    loop: () => ({
      name: 'hiku-reviews',
      intervalMs: 5_000,
      idleCeilingMs: 30_000,
      tick: async () => {
        const now = deps.clock();
        if (now - lastReclaim >= RECLAIM_EVERY_MS) {
          lastReclaim = now;
          // A job interrupted by a restart is claimable again once its lease has lapsed.
          await realQueue().reclaimExpired({ limit: 20 }).catch(() => deps.log('hiku_review_reclaim_failed'));
        }
        return (await realRunner().tick()) > 0;
      },
    }),
    async withReviewSpend(usage) {
      try {
        const spent = await realDb().spendSince(usage.dayStart);
        return spent > 0 ? { ...usage, globalCostUsd: usage.globalCostUsd + spent } : usage;
      } catch {
        return usage;
      }
    },
    setWake: (fn) => {
      wake = fn;
    },
    stop: async () => {
      await runner?.stop();
    },
  };
}
