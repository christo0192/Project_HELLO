/**
 * lib/impact-facts/gate.ts — may an impact read use the stored facts? (M045 S12)
 *
 * Only when the database is fully ARMED (cached per process, 60 s) and the shared read repair leaves
 * nothing pending within the read's deadline. Everything else answers `ready: false` with a reason,
 * and the caller reads the view. One gate per process (the armed cache and the repair are shared by
 * every impact read and by the lane), so concurrent reads never multiply database requests.
 */
import type { SupabaseClient } from '@supabase/supabase-js';
import { loadImpactFactsConfig, type ImpactFactsConfig } from './config.js';
import { createImpactFactsStore, type ImpactFactsStore } from './store.js';
import {
  createArmedCache,
  createImpactFactsRepairer,
  type ArmedCache,
  type FreshnessOutcome,
  type ImpactFactsRepairer,
} from './refresher.js';

export interface GateOutcome {
  ready: boolean;
  reason: FreshnessOutcome['reason'] | 'not_armed';
}

export interface ImpactFactsGate {
  check(): Promise<GateOutcome>;
}

export interface ImpactFactsShared {
  store: ImpactFactsStore;
  armed: ArmedCache;
  repairer: ImpactFactsRepairer;
  gate: ImpactFactsGate;
}

export function createImpactFactsShared(store: ImpactFactsStore, config: ImpactFactsConfig): ImpactFactsShared {
  const armed = createArmedCache(store, { ttlMs: config.armedCacheMs });
  const repairer = createImpactFactsRepairer(store, {
    maxLinks: config.maxLinks,
    leaseSeconds: config.leaseSeconds,
    busyRetryMs: config.busyRetryMs,
    busyRetryJitterMs: config.busyRetryJitterMs,
  });
  const gate: ImpactFactsGate = {
    check: async () => {
      if (!(await armed.isArmed())) return { ready: false, reason: 'not_armed' };
      return repairer.fresh(loadImpactFactsConfig().readRepairMs);
    },
  };
  return { store, armed, repairer, gate };
}

let shared: ImpactFactsShared | null = null;

/** The process's one gate, armed cache and repair (built on first use, only in `facts` mode). */
export function sharedImpactFacts(client: SupabaseClient): ImpactFactsShared {
  shared ??= createImpactFactsShared(createImpactFactsStore(client), loadImpactFactsConfig());
  return shared;
}

/** Tests only. */
export function resetSharedImpactFactsForTests(): void {
  shared = null;
}
