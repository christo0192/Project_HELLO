/**
 * lib/impact-facts/store.ts — the Business impact read model's database calls (migration 0190),
 * behind one narrow interface so the lane, the read repair and the operator scripts are tested
 * against fakes. Every write goes through a SECURITY DEFINER RPC: the service role may only SELECT
 * the two tables.
 *
 * Every method throws on an error answer or an answer of the wrong shape; callers catch, log a fixed
 * code and carry on. No driver message is ever logged (it can name tables and values).
 */
import type { SupabaseClient } from '@supabase/supabase-js';

/** One impact_facts_refresh pass, counts only. */
export interface ImpactRefreshResult {
  /** Another refresh held the single-flight lock: nothing was done. */
  busy: boolean;
  /** Marks claimed (and cleared or backed off). */
  claimed: number;
  /** Application links they resolved to. */
  links: number;
  /** Facts rows written (an unchanged application writes none). */
  written: number;
  /** Facts rows removed (applications that left the view). */
  removed: number;
  /** Marks that failed alone and were backed off. */
  failed: number;
  /** Marks left after the pass, backed-off ones included. */
  pending: number;
}

export interface ImpactFactsStore {
  refresh(limit: number): Promise<ImpactRefreshResult>;
  /** Counts only (impact_facts_health). */
  health(): Promise<Record<string, unknown>>;
  /** Counts and column names only (impact_facts_compare): one full evaluation of the view. */
  compare(): Promise<Record<string, unknown>>;
  /** Marks every link whose stored facts differ from the view; answers the marks written. */
  markDrift(): Promise<number>;
  /** Marks every link; answers the marks written. */
  markAll(): Promise<number>;
}

export class ImpactFactsRpcError extends Error {
  constructor(fn: string) {
    super(`${fn}_rpc_error`);
    this.name = 'ImpactFactsRpcError';
  }
}

function count(v: unknown, fn: string): number {
  if (typeof v !== 'number' || !Number.isInteger(v) || v < 0) throw new ImpactFactsRpcError(fn);
  return v;
}

/** The pass a refresh RPC answered, checked field by field. */
export function parseRefreshResult(data: unknown): ImpactRefreshResult {
  const fn = 'impact_facts_refresh';
  if (data === null || typeof data !== 'object' || Array.isArray(data)) throw new ImpactFactsRpcError(fn);
  const o = data as Record<string, unknown>;
  if (typeof o.busy !== 'boolean') throw new ImpactFactsRpcError(fn);
  return {
    busy: o.busy,
    claimed: count(o.claimed, fn),
    links: count(o.links, fn),
    written: count(o.written, fn),
    removed: count(o.removed, fn),
    failed: count(o.failed, fn),
    pending: count(o.pending, fn),
  };
}

export function createImpactFactsStore(client: SupabaseClient): ImpactFactsStore {
  const call = async (fn: string, args: Record<string, unknown> = {}): Promise<unknown> => {
    const { data, error } = await client.rpc(fn, args);
    if (error) throw new ImpactFactsRpcError(fn);
    return data;
  };
  const object = (fn: string, data: unknown): Record<string, unknown> => {
    if (data === null || typeof data !== 'object' || Array.isArray(data)) throw new ImpactFactsRpcError(fn);
    return data as Record<string, unknown>;
  };
  return {
    refresh: async (limit) => parseRefreshResult(await call('impact_facts_refresh', { p_limit: limit })),
    health: async () => object('impact_facts_health', await call('impact_facts_health')),
    compare: async () => object('impact_facts_compare', await call('impact_facts_compare')),
    markDrift: async () => count(await call('impact_facts_mark_drift'), 'impact_facts_mark_drift'),
    markAll: async () => count(await call('impact_facts_mark_all'), 'impact_facts_mark_all'),
  };
}
