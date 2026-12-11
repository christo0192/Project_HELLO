/**
 * lib/impact-facts/store.ts — the Business impact read model's database calls (migration 0190),
 * behind one narrow interface so the gate, the lane and the operator scripts are tested against
 * fakes. Every write goes through a SECURITY DEFINER RPC: the service role may only SELECT the two
 * tables.
 *
 * Every method throws on an error answer or an answer of the wrong shape; callers catch, log a fixed
 * code and carry on. No driver message is ever logged (it can name tables and values).
 */
import type { SupabaseClient } from '@supabase/supabase-js';

export type ImpactArmed = 'all' | 'some' | 'none';

/** impact_facts_claim: busy, or what was claimed (token null: nothing claimable now). */
export type ImpactClaim =
  | { busy: true }
  | {
    busy: false;
    token: string | null;
    marks: number;
    links: number;
    /** A mark that failed before, claimed alone. */
    retry: boolean;
    /** Claims whose lease ran out, recorded as failures by this claim. */
    expired: number;
    /** Marks that have failed at least once (count). */
    failedBefore: number;
    /** Any mark left (an existence test). */
    pending: boolean;
  };

/** impact_facts_apply. */
export interface ImpactApply {
  status: 'ok' | 'failed' | 'lease_lost';
  links: number;
  written: number;
  removed: number;
  failed: number;
  pending: boolean;
}

export interface ImpactFactsStore {
  armed(): Promise<ImpactArmed>;
  claim(maxLinks: number, leaseSeconds: number): Promise<ImpactClaim>;
  apply(token: string): Promise<ImpactApply>;
  /** Counts only (impact_facts_health). */
  health(): Promise<Record<string, unknown>>;
  /** Counts and column names only (impact_facts_compare): one full evaluation of the view. */
  compare(): Promise<Record<string, unknown>>;
  /** Marks at most `limit` drifted applications; counts only. */
  markDrift(limit: number): Promise<Record<string, unknown>>;
  markAll(): Promise<Record<string, unknown>>;
  arm(): Promise<Record<string, unknown>>;
  disarm(): Promise<Record<string, unknown>>;
}

export class ImpactFactsRpcError extends Error {
  constructor(fn: string) {
    super(`${fn}_rpc_error`);
    this.name = 'ImpactFactsRpcError';
  }
}

function obj(v: unknown, fn: string): Record<string, unknown> {
  if (v === null || typeof v !== 'object' || Array.isArray(v)) throw new ImpactFactsRpcError(fn);
  return v as Record<string, unknown>;
}
function count(v: unknown, fn: string): number {
  if (typeof v !== 'number' || !Number.isInteger(v) || v < 0) throw new ImpactFactsRpcError(fn);
  return v;
}
function bool(v: unknown, fn: string): boolean {
  if (typeof v !== 'boolean') throw new ImpactFactsRpcError(fn);
  return v;
}

export function parseClaim(data: unknown): ImpactClaim {
  const fn = 'impact_facts_claim';
  const o = obj(data, fn);
  if (bool(o.busy, fn)) return { busy: true };
  if (o.token !== null && typeof o.token !== 'string') throw new ImpactFactsRpcError(fn);
  return {
    busy: false,
    token: o.token as string | null,
    marks: count(o.marks, fn),
    links: count(o.links, fn),
    retry: bool(o.retry, fn),
    expired: count(o.expired, fn),
    failedBefore: count(o.failed_before, fn),
    pending: bool(o.pending, fn),
  };
}

export function parseApply(data: unknown): ImpactApply {
  const fn = 'impact_facts_apply';
  const o = obj(data, fn);
  if (o.status !== 'ok' && o.status !== 'failed' && o.status !== 'lease_lost') throw new ImpactFactsRpcError(fn);
  return {
    status: o.status,
    links: count(o.links, fn),
    written: count(o.written, fn),
    removed: count(o.removed, fn),
    failed: count(o.failed, fn),
    pending: bool(o.pending, fn),
  };
}

export function createImpactFactsStore(client: SupabaseClient): ImpactFactsStore {
  const call = async (fn: string, args: Record<string, unknown> = {}): Promise<unknown> => {
    const { data, error } = await client.rpc(fn, args);
    if (error) throw new ImpactFactsRpcError(fn);
    return data;
  };
  return {
    armed: async () => {
      const v = await call('impact_facts_armed');
      if (v !== 'all' && v !== 'some' && v !== 'none') throw new ImpactFactsRpcError('impact_facts_armed');
      return v;
    },
    claim: async (maxLinks, leaseSeconds) =>
      parseClaim(await call('impact_facts_claim', { p_max_links: maxLinks, p_lease_seconds: leaseSeconds, p_max_marks: 200 })),
    apply: async (token) => parseApply(await call('impact_facts_apply', { p_token: token })),
    health: async () => obj(await call('impact_facts_health'), 'impact_facts_health'),
    compare: async () => obj(await call('impact_facts_compare'), 'impact_facts_compare'),
    markDrift: async (limit) => obj(await call('impact_facts_mark_drift', { p_limit: limit }), 'impact_facts_mark_drift'),
    markAll: async () => obj(await call('impact_facts_mark_all'), 'impact_facts_mark_all'),
    arm: async () => obj(await call('impact_facts_arm'), 'impact_facts_arm'),
    disarm: async () => obj(await call('impact_facts_disarm'), 'impact_facts_disarm'),
  };
}
