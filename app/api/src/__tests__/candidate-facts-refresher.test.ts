/**
 * M045 S9 freshness: the refresher, read repair, the runtime's two loops, shadow mode and the switch.
 *
 * Against an in-memory store that behaves like migration 0188's RPCs (claim under a token with
 * stamps, apply clears only the claim's marks, release re-opens them). The SQL itself is proven
 * in app/supabase/tests/candidate_list_facts_assert.sql.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { refreshOnce, repairDirty, type RefresherDeps } from '../lib/candidate-facts/refresher.js';
import { createCandidateFactsRuntime } from '../lib/candidate-facts/runtime.js';
import { factsVersion, loadCandidateFactsConfig, parseCandidateListMode, parseReadRepairMs } from '../lib/candidate-facts/config.js';
import { resetShadowSamplingForTests, runShadowComparison, scheduleCandidateFactsShadow } from '../lib/candidate-facts/shadow.js';
import type { ApplyResult, CandidateFactsStore, Claim, DriftResult } from '../lib/candidate-facts/store.js';
import type { CandidateFactsRow, StampedFactsRow, StoredFactsRow } from '../lib/candidate-facts/facts.js';
import type { ComputeResult } from '../lib/candidate-facts/compute.js';
import { parseCompareArgs } from '../../scripts/candidate-facts-compare.js';

vi.mock('../lib/supabase.js', async () => {
  const { scaleDb } = await import('./support/scale-db.js');
  return { supabase: scaleDb.client, RESUME_BUCKET: 'resumes_v2' };
});

const id = (n: number): string => `0d000000-0000-4000-8000-${String(n).padStart(12, '0')}`;

function fact(candidateId: string): CandidateFactsRow {
  return {
    candidate_id: candidateId, role_id: null, owner_id: null, created_at: '2026-11-20T00:00:00.000Z', status: 'queued',
    status_key: 'queued', status_key_viewer: 'queued', decision_blocked: false, latest_session_id: null,
    latest_recommendation: null, latest_score: null, resume_review: null, intake_type: null, ashby_job_mapping_id: null,
    dial_count: 0, phone_state: null, phone_state_reason: null, last_dialed_at: null, review_state: null, reviewed_at: null,
    reviewed_by: null, in_flight_shell: false, waiting_since: '2026-11-20T00:00:00.000Z',
  };
}

/** The 0188 RPCs in memory. */
class MemoryStore implements CandidateFactsStore {
  marks: Array<{ mark: number; candidate: string; token: string | null }> = [];
  facts = new Map<string, StampedFactsRow & { version: number }>();
  nextMark = 1;
  tokens = 0;
  claims: number[] = [];
  released = 0;
  failApply = false;
  failClaim = false;

  mark(ids: string[]): void {
    for (const c of ids) if (!this.marks.some((m) => m.candidate === c && m.token === null)) this.marks.push({ mark: this.nextMark++, candidate: c, token: null });
  }
  async claim(limit: number): Promise<Claim | null> {
    if (this.failClaim) throw new Error('down');
    const free = this.marks.filter((m) => m.token === null).slice(0, limit);
    if (free.length === 0) return null;
    const token = `t${++this.tokens}`;
    for (const m of free) m.token = token;
    const candidates = [...new Set(free.map((m) => m.candidate))].map((c) => ({ candidate_id: c, source_stamp: 'a'.repeat(32) }));
    this.claims.push(candidates.length);
    return { token, claimed_at: new Date(this.tokens * 1000).toISOString(), candidates };
  }
  async apply(claim: Pick<Claim, 'token'>, version: number, rows: StampedFactsRow[]): Promise<ApplyResult> {
    if (this.failApply) throw new Error('down');
    for (const r of rows) this.facts.set(r.candidate_id, { ...r, version });
    const before = this.marks.length;
    this.marks = this.marks.filter((m) => m.token !== claim.token);
    return { written: rows.length, removed: 0, marks_cleared: before - this.marks.length };
  }
  async release(token: string): Promise<number> {
    this.released += 1;
    let n = 0;
    for (const m of this.marks) if (m.token === token) { m.token = null; n += 1; }
    return n;
  }
  async markDirty(ids: string[]): Promise<number> { this.mark(ids); return ids.length; }
  async dirtyCount(): Promise<number> { return new Set(this.marks.map((m) => m.candidate)).size; }
  driftCalls: Array<string | null> = [];
  driftPages = 3;
  async drift(after: string | null): Promise<DriftResult> {
    this.driftCalls.push(after);
    const page = this.driftCalls.filter((a) => a !== undefined).length;
    return { checked: 10, drifted: 1, drifted_unmarked: 0, marked: 1, next_after: page % this.driftPages === 0 ? null : id(page) };
  }
  cubeRebuilds = 0;
  async cubeRebuild(): Promise<number> { this.cubeRebuilds += 1; return 0; }
  async health(): Promise<Record<string, number | null>> { return { facts_without_candidate: 0 }; }
  async readFacts(ids: readonly string[]): Promise<Map<string, StoredFactsRow>> {
    const out = new Map<string, StoredFactsRow>();
    for (const i of ids) {
      const f = this.facts.get(i);
      if (f) out.set(i, { ...f, facts_version: f.version, source_claimed_at: '', refreshed_at: '' });
    }
    return out;
  }
  async readDirty(ids: readonly string[]): Promise<Set<string>> {
    return new Set(ids.filter((i) => this.marks.some((m) => m.candidate === i)));
  }
}

const okCompute = async (ids: readonly string[]): Promise<ComputeResult> => ({ ok: true, rows: ids.map(fact), missing: [] });

function depsFor(store: MemoryStore, compute = okCompute): RefresherDeps {
  return { store, version: () => 3, compute, leaseSeconds: 120 };
}

beforeEach(() => {
  vi.spyOn(console, 'warn').mockImplementation(() => {});
  vi.spyOn(console, 'log').mockImplementation(() => {});
  vi.spyOn(console, 'info').mockImplementation(() => {});
});
afterEach(() => {
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
  vi.useRealTimers();
});

describe('one refresh pass', () => {
  it('claims, computes and applies, and the marks are gone', async () => {
    const store = new MemoryStore();
    store.mark([id(1), id(2)]);
    const out = await refreshOnce(depsFor(store), { limit: 200 });
    expect(out).toEqual({ claimed: 2, written: 2, failed: false });
    expect(store.marks).toEqual([]);
    expect(store.facts.get(id(1))).toMatchObject({ source_stamp: 'a'.repeat(32), version: 3 });
  });

  it('does nothing, and calls no computation, when nothing is dirty', async () => {
    const compute = vi.fn(okCompute);
    expect(await refreshOnce(depsFor(new MemoryStore(), compute), { limit: 200 })).toEqual({ claimed: 0, written: 0, failed: false });
    expect(compute).not.toHaveBeenCalled();
  });

  it('a failed computation re-marks: the claim is released and claimable again', async () => {
    const store = new MemoryStore();
    store.mark([id(1)]);
    const out = await refreshOnce(depsFor(store, async () => ({ ok: false, reason: 'links_read' })), { limit: 200 });
    expect(out).toMatchObject({ claimed: 1, failed: true });
    expect(store.released).toBe(1);
    expect(store.marks).toEqual([expect.objectContaining({ candidate: id(1), token: null })]);
    expect(store.facts.size).toBe(0);
  });

  it('a failed apply re-marks too, and a throwing computation never escapes', async () => {
    const store = new MemoryStore();
    store.mark([id(1)]);
    store.failApply = true;
    expect(await refreshOnce(depsFor(store), { limit: 200 })).toMatchObject({ failed: true });
    expect(store.marks[0].token).toBeNull();
    store.failApply = false;
    expect(await refreshOnce(depsFor(store, async () => { throw new Error('boom'); }), { limit: 200 })).toMatchObject({ failed: true });
    expect(store.marks[0].token).toBeNull();
  });

  it('a failed claim is a failed pass, not an exception', async () => {
    const store = new MemoryStore();
    store.failClaim = true;
    expect(await refreshOnce(depsFor(store), { limit: 200 })).toEqual({ claimed: 0, written: 0, failed: true });
  });

  it('a burst of 1,000 dirty rows drains in bounded batches of 200', async () => {
    const store = new MemoryStore();
    store.mark(Array.from({ length: 1000 }, (_, i) => id(i)));
    let passes = 0;
    while ((await refreshOnce(depsFor(store), { limit: 200 })).claimed > 0) passes += 1;
    expect(passes).toBe(5);
    expect(store.claims).toEqual([200, 200, 200, 200, 200]);
    expect(store.marks).toEqual([]);
    expect(store.facts.size).toBe(1000);
  });
});

describe('read repair is bounded by time, not rows', () => {
  it('answers at about the budget with the rows still pending, however slow the refresh is', async () => {
    const store = new MemoryStore();
    store.mark(Array.from({ length: 400 }, (_, i) => id(i)));
    const slow = async (ids: readonly string[]): Promise<ComputeResult> => {
      await new Promise((r) => setTimeout(r, 400));
      return okCompute(ids);
    };
    const started = Date.now();
    const out = await repairDirty(depsFor(store, slow), { budgetMs: 150, batchSize: 50 });
    const took = Date.now() - started;
    expect(took).toBeGreaterThanOrEqual(140);
    expect(took).toBeLessThan(380);
    expect(out.timedOut).toBe(true);
    expect(out.pending).toBe(400);
  });

  it('refreshes every dirty row when there is time, and answers 0 pending', async () => {
    const store = new MemoryStore();
    store.mark(Array.from({ length: 120 }, (_, i) => id(i)));
    const out = await repairDirty(depsFor(store), { budgetMs: 5_000, batchSize: 50 });
    expect(out).toEqual({ refreshed: 120, pending: 0, timedOut: false });
  });

  it('a budget of 0 refreshes nothing and only counts', async () => {
    const store = new MemoryStore();
    store.mark([id(1)]);
    const compute = vi.fn(okCompute);
    const out = await repairDirty(depsFor(store, compute), { budgetMs: 0, batchSize: 50 });
    expect(out).toMatchObject({ refreshed: 0, pending: 1 });
    expect(compute).not.toHaveBeenCalled();
  });
});

describe('the switch', () => {
  it('defaults to legacy for anything but shadow or server', () => {
    for (const v of [undefined, '', 'legacy', 'LEGACY', 'on', 'true', 'serverx']) expect(parseCandidateListMode(v)).toBe('legacy');
    expect(parseCandidateListMode(' Shadow ')).toBe('shadow');
    expect(parseCandidateListMode('server')).toBe('server');
    vi.stubEnv('CANDIDATE_LIST_MODE', '');
    expect(loadCandidateFactsConfig().mode).toBe('legacy');
  });

  it('read repair budget: 150 by default, clamped to 2000, 0 allowed', () => {
    expect(parseReadRepairMs(undefined)).toBe(150);
    expect(parseReadRepairMs('abc')).toBe(150);
    expect(parseReadRepairMs('-5')).toBe(150);
    expect(parseReadRepairMs('0')).toBe(0);
    expect(parseReadRepairMs('90000')).toBe(2000);
  });

  it('the facts version carries the phone flag', () => {
    expect(factsVersion(true)).toBe(factsVersion(false) + 1);
  });

  it('legacy builds no runtime at all: no scheduler, no timer, no store call', () => {
    const store = new MemoryStore();
    const claim = vi.spyOn(store, 'claim');
    vi.stubEnv('CANDIDATE_LIST_MODE', 'legacy');
    expect(createCandidateFactsRuntime({ store })).toBeNull();
    vi.stubEnv('CANDIDATE_LIST_MODE', '');
    expect(createCandidateFactsRuntime({ store })).toBeNull();
    expect(claim).not.toHaveBeenCalled();
  });
});

describe('the runtime loops', () => {
  const config = (mode: 'shadow' | 'server') => ({ ...loadCandidateFactsConfig(), mode });

  it('the refresh tick reports work only when it refreshed something', async () => {
    const store = new MemoryStore();
    const rt = createCandidateFactsRuntime({ store, config: config('shadow'), compute: okCompute })!;
    expect(await rt.refreshTick()).toBe(false);
    store.mark([id(1)]);
    expect(await rt.refreshTick()).toBe(true);
    await rt.stop();
  });

  it('the drift tick walks every range by cursor, rebuilds the cube at the end, then waits an hour', async () => {
    const store = new MemoryStore();
    let clock = 0;
    const rt = createCandidateFactsRuntime({ store, config: config('server'), compute: okCompute, now: () => clock })!;
    expect(await rt.driftTick()).toBe(true);
    expect(store.driftCalls).toEqual([null, id(1), id(2)]);
    expect(store.cubeRebuilds).toBe(1);
    clock += 10 * 60_000;
    expect(await rt.driftTick()).toBe(false); // not due yet
    expect(store.driftCalls).toHaveLength(3);
    clock += 60 * 60_000;
    expect(await rt.driftTick()).toBe(true);
    expect(store.driftCalls).toHaveLength(6);
    await rt.stop();
  });

  it('the drift tick stops at its budget and resumes from its cursor', async () => {
    const store = new MemoryStore();
    store.driftPages = 1000;
    let clock = 0;
    const rt = createCandidateFactsRuntime({ store, config: { ...config('shadow'), driftTickBudgetMs: 3 }, compute: okCompute, now: () => clock++ })!;
    await rt.driftTick();
    const first = store.driftCalls.length;
    expect(first).toBeGreaterThan(0);
    expect(first).toBeLessThan(5);
    await rt.driftTick();
    expect(store.driftCalls[first]).toBe(id(first)); // resumed where it stopped
    expect(store.cubeRebuilds).toBe(0);
    await rt.stop();
  });
});

describe('shadow mode', () => {
  it('with the switch at its default, a list answer schedules nothing', async () => {
    vi.useFakeTimers();
    vi.stubEnv('CANDIDATE_LIST_MODE', '');
    resetShadowSamplingForTests();
    for (let i = 0; i < 25; i += 1) scheduleCandidateFactsShadow([{ id: id(1) }], 'admin');
    expect(vi.getTimerCount()).toBe(0);
  });

  it('samples 1 request in 10', () => {
    vi.useFakeTimers();
    vi.stubEnv('CANDIDATE_LIST_MODE', 'shadow');
    resetShadowSamplingForTests();
    for (let i = 0; i < 9; i += 1) scheduleCandidateFactsShadow([{ id: id(1) }], 'admin');
    expect(vi.getTimerCount()).toBe(0);
    scheduleCandidateFactsShadow([{ id: id(1) }], 'admin');
    expect(vi.getTimerCount()).toBe(1);
  });

  it('logs counts and field names only: no id, no value', async () => {
    const store = new MemoryStore();
    store.facts.set(id(1), { ...fact(id(1)), source_stamp: 'a'.repeat(32), version: 3 });
    store.facts.set(id(2), { ...fact(id(2)), dial_count: 7, source_stamp: 'a'.repeat(32), version: 3 });
    const lines: string[] = [];
    vi.spyOn(process.stdout, 'write').mockImplementation((chunk: unknown) => { lines.push(String(chunk)); return true; });
    (console.log as unknown as ReturnType<typeof vi.fn>).mockImplementation((...a: unknown[]) => { lines.push(a.map(String).join(' ')); });
    (console.info as unknown as ReturnType<typeof vi.fn>).mockImplementation((...a: unknown[]) => { lines.push(a.map(String).join(' ')); });
    const legacy = [
      { ...fact(id(1)), id: id(1), name: 'Made Up', ashby_job_status: null, ashby_job_id: null, review_state: null, reviewed_at: null, reviewed_by: null },
      { ...fact(id(2)), id: id(2), name: 'Made Up', ashby_job_status: null, ashby_job_id: null, review_state: null, reviewed_at: null, reviewed_by: null },
      { ...fact(id(3)), id: id(3), name: 'Made Up', ashby_job_status: null, ashby_job_id: null, review_state: null, reviewed_at: null, reviewed_by: null },
    ];
    const tally = await runShadowComparison(legacy, 'admin', store);
    expect(tally).toMatchObject({ compared: 3, missing: 1, mismatched_rows: 1, fields: { dial_count: 1 } });
    const logged = lines.join('\n');
    expect(logged).toContain('candidate_facts_shadow');
    expect(logged).toContain('rows:3:missing:1:mismatched:1:pending:0');
    expect(logged).toContain('dial_count:1');
    expect(logged).not.toMatch(/[0-9a-f]{8}-[0-9a-f]{4}-|Made Up/);
  });
});

describe('the complete comparison script options', () => {
  it('reads the bounded options and refuses anything else', () => {
    expect(parseCompareArgs([])).toEqual({ from: 0, batch: 200, budgetMs: 60_000, pauseMs: 250, health: false });
    expect(parseCompareArgs(['--from', '4000', '--batch', '500', '--budget-ms', '1000', '--pause-ms', '0'])).toMatchObject({ from: 4000, batch: 500, budgetMs: 1000, pauseMs: 0 });
    expect(parseCompareArgs(['--health'])).toMatchObject({ health: true });
    expect(typeof parseCompareArgs(['--batch', '501'])).toBe('string');
    expect(typeof parseCompareArgs(['--from', '-1'])).toBe('string');
    expect(typeof parseCompareArgs(['--ids', 'x'])).toBe('string');
  });
});
