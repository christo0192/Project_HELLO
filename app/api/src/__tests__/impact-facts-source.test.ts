/**
 * The Business impact read model's switch, read repair, lane and operator scripts (M045 S12).
 *
 * Zero network: a fake Supabase client records every RPC and answers what Postgres answered on the
 * 0140 fixture (fixtures/impact-postgres.json); the stored facts are proven equal to the view on real
 * Postgres by app/supabase/tests/impact_application_facts_assert.sql, which is why the same fixture
 * answer stands for the v2 functions here.
 *
 * Pins:
 *   - IMPACT_SOURCE: unset / `view` / `facts` / anything else (= view, one warn line per process);
 *   - `view` (the default) makes exactly today's calls, with today's arguments, and NO other
 *     database request (no refresh, no read repair);
 *   - `facts`: the read repair first, then the `_v2` function with the SAME arguments when nothing
 *     is pending, the 0140 function when something is (or the repair failed), logged as a count;
 *   - the routes answer the same body and write the same audit rows in both modes;
 *   - the read repair is bounded by time, retries a busy lock, stops when only backed-off marks
 *     are left; the lane is silent when idle (one request per idle check); the runtime is built
 *     only when a switch asks for it;
 *   - the warm and compare scripts' options and the drain.
 */
import { afterEach, describe, expect, it, vi } from 'vitest';
import express, { type NextFunction, type Request, type Response } from 'express';
import request from 'supertest';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, resolve } from 'node:path';
import type { SupabaseClient } from '@supabase/supabase-js';
import { createImpactRouter } from '../routes/impact.js';
import { getAuditSink, setAuditSink, type AuditEntry } from '../lib/audit.js';
import { createSupabaseImpactStore, type ImpactRpcAnswer } from '../lib/impact.js';
import {
  impactSource,
  loadImpactFactsConfig,
  parseImpactReadRepairMs,
  parseImpactSource,
  resetImpactSourceWarningForTests,
  type ImpactSource,
} from '../lib/impact-facts/config.js';
import { createImpactFactsLane, ensureImpactFactsFresh } from '../lib/impact-facts/refresher.js';
import {
  createImpactFactsStore,
  parseRefreshResult,
  type ImpactFactsStore,
  type ImpactRefreshResult,
} from '../lib/impact-facts/store.js';
import { warmImpactFacts } from '../lib/impact-facts/warm.js';
import { createCandidateFactsRuntime } from '../lib/candidate-facts/runtime.js';
import { loadCandidateFactsConfig, type CandidateFactsConfig } from '../lib/candidate-facts/config.js';
import { parseWarmArgs } from '../../scripts/impact-facts-warm.js';
import { compareIsClean, parseCompareArgs } from '../../scripts/impact-facts-compare.js';

const HERE = dirname(fileURLToPath(import.meta.url));
const PG = JSON.parse(readFileSync(resolve(HERE, 'fixtures/impact-postgres.json'), 'utf8')) as Record<string, ImpactRpcAnswer>;
const ADMIN = '44444444-4444-4444-8444-444444444444';
const INTERVIEWER = '55555555-5555-4555-8555-555555555555';
const NOW = new Date('2026-11-10T06:30:00.000Z');
const clone = <T>(v: T): T => JSON.parse(JSON.stringify(v)) as T;

const IDLE: ImpactRefreshResult = { busy: false, claimed: 0, links: 0, written: 0, removed: 0, failed: 0, pending: 0 };

interface Call { fn: string; args: Record<string, unknown> }

/** A Supabase client that records every RPC and answers from `answers` (an Error answers an error). */
function fakeClient(answers: Record<string, unknown | (() => unknown)>) {
  const calls: Call[] = [];
  const client = {
    rpc: async (fn: string, args: Record<string, unknown> = {}) => {
      calls.push({ fn, args: clone(args) });
      const a = answers[fn];
      const v = typeof a === 'function' ? (a as () => unknown)() : a;
      if (v === undefined || v instanceof Error) return { data: null, error: { message: 'driver says no' } };
      return { data: clone(v), error: null };
    },
  } as unknown as SupabaseClient;
  return { client, calls };
}

const PG_ANSWERS = {
  impact_summary: PG.summaryOn,
  impact_summary_v2: PG.summaryOn,
  impact_candidates: PG.candidatesAllHired,
  impact_candidates_v2: PG.candidatesAllHired,
  ashby_impact_mapping_settings: PG.mappingSettings,
};

const SUMMARY_ARGS = {
  p_from: '2026-09-01', p_to: '2026-11-10', p_job: null, p_progress_enabled: true, p_now: NOW.toISOString(),
};
const SUMMARY_INPUT = { from: '2026-09-01', to: '2026-11-10', job: null };
const CANDIDATES_INPUT = {
  from: null, to: null, job: null,
  target: { kind: 'step' as const, step: 'hired' as const, dropped: false },
  scope: { kind: 'all' as const },
  page: 1, pageSize: 50,
};
const CANDIDATES_ARGS = {
  p_from: null, p_to: null, p_job: null, p_step: 'hired', p_verdict: null, p_outcome: null, p_leave_stage_id: null,
  p_dropped: false, p_scope: 'all', p_owner_id: null, p_page: 1, p_page_size: 50, p_progress_enabled: true,
  p_now: NOW.toISOString(),
};

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  resetImpactSourceWarningForTests();
});

// ── The switch ───────────────────────────────────────────────────────────

describe('IMPACT_SOURCE', () => {
  it.each([
    [undefined, 'view', true],
    ['', 'view', true],
    ['view', 'view', true],
    [' VIEW ', 'view', true],
    ['facts', 'facts', true],
    ['Facts\n', 'facts', true],
    ['fact', 'view', false],
    ['true', 'view', false],
    ['shadow', 'view', false],
  ] as const)('%j is %s (recognised: %s)', (raw, source, recognised) => {
    expect(parseImpactSource(raw)).toEqual({ source, recognised });
  });

  it('an unrecognised value means view and writes ONE warn line per process, without the value', () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    expect(impactSource('sometimes')).toBe('view');
    expect(impactSource('sometimes')).toBe('view');
    expect(impactSource('facts')).toBe('facts');
    expect(warn).toHaveBeenCalledTimes(1);
    const line = String(warn.mock.calls[0][0]);
    expect(line).toContain('impact_source_unrecognised');
    expect(line).not.toContain('sometimes');
  });

  it('unset, view and facts write no warn line', () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    impactSource(undefined);
    impactSource('view');
    impactSource('facts');
    expect(warn).not.toHaveBeenCalled();
  });

  it('is read from the environment at each call', () => {
    vi.stubEnv('IMPACT_SOURCE', 'facts');
    expect(loadImpactFactsConfig().source).toBe('facts');
    vi.stubEnv('IMPACT_SOURCE', 'view');
    expect(loadImpactFactsConfig().source).toBe('view');
  });

  it.each([
    [undefined, 1000], ['', 1000], ['0', 0], ['250', 250], ['5000', 5000], ['99999', 5000], ['-1', 1000], ['1.5', 1000], ['x', 1000],
  ] as const)('IMPACT_READ_REPAIR_MS %j is %d', (raw, ms) => {
    expect(parseImpactReadRepairMs(raw)).toBe(ms);
  });
});

// ── The store: which function is called ──────────────────────────────────

describe('view (the default): exactly today', () => {
  it.each(['view', 'unset', 'garbage'] as const)('%s: one call each, the 0140 function, today\'s arguments, nothing else', async (mode) => {
    if (mode === 'unset') vi.stubEnv('IMPACT_SOURCE', '');
    if (mode === 'garbage') { vi.stubEnv('IMPACT_SOURCE', 'banana'); vi.spyOn(console, 'warn').mockImplementation(() => {}); }
    if (mode === 'view') vi.stubEnv('IMPACT_SOURCE', 'view');
    const { client, calls } = fakeClient(PG_ANSWERS);
    const freshen = vi.fn();
    const store = createSupabaseImpactStore(client, { freshen });
    await store.summary(SUMMARY_INPUT, true, NOW);
    await store.candidates(CANDIDATES_INPUT, true, NOW);
    expect(calls).toEqual([
      { fn: 'impact_summary', args: SUMMARY_ARGS },
      { fn: 'impact_candidates', args: CANDIDATES_ARGS },
    ]);
    expect(freshen).not.toHaveBeenCalled();
  });

  it('the default store reads the environment (no option given)', async () => {
    vi.stubEnv('IMPACT_SOURCE', 'view');
    const { client, calls } = fakeClient(PG_ANSWERS);
    await createSupabaseImpactStore(client).summary(SUMMARY_INPUT, true, NOW);
    expect(calls.map((c) => c.fn)).toEqual(['impact_summary']);
  });
});

describe('facts', () => {
  it('repairs first, then reads the _v2 functions with the same arguments', async () => {
    vi.stubEnv('IMPACT_SOURCE', 'facts');
    const { client, calls } = fakeClient({ ...PG_ANSWERS, impact_facts_refresh: IDLE });
    const store = createSupabaseImpactStore(client);
    await store.summary(SUMMARY_INPUT, true, NOW);
    await store.candidates(CANDIDATES_INPUT, true, NOW);
    expect(calls).toEqual([
      { fn: 'impact_facts_refresh', args: { p_limit: 200 } },
      { fn: 'impact_summary_v2', args: SUMMARY_ARGS },
      { fn: 'impact_facts_refresh', args: { p_limit: 200 } },
      { fn: 'impact_candidates_v2', args: CANDIDATES_ARGS },
    ]);
  });

  it('marks still pending after the repair: the view answers, and the fallback is logged as a count', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const { client, calls } = fakeClient({
      ...PG_ANSWERS,
      // Only backed-off marks are left: nothing claimable, three pending.
      impact_facts_refresh: { ...IDLE, pending: 3 },
    });
    const store = createSupabaseImpactStore(client, { source: () => 'facts' });
    await store.summary(SUMMARY_INPUT, true, NOW);
    expect(calls.map((c) => c.fn)).toEqual(['impact_facts_refresh', 'impact_summary']);
    expect(calls[1].args).toEqual(SUMMARY_ARGS);
    const lines = warn.mock.calls.map((c) => String(c[0]));
    expect(lines.some((l) => l.includes('impact_facts_fallback') && l.includes('pending:3'))).toBe(true);
  });

  it('a failed repair falls back to the view, never to an error', async () => {
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    const { client, calls } = fakeClient({ ...PG_ANSWERS, impact_facts_refresh: new Error('down') });
    const store = createSupabaseImpactStore(client, { source: () => 'facts' });
    expect((await store.candidates(CANDIDATES_INPUT, true, NOW)).status).toBe('ok');
    expect(calls.map((c) => c.fn)).toEqual(['impact_facts_refresh', 'impact_candidates']);
  });

  it('a malformed refresh answer is a failed repair (view), not a read of the facts', async () => {
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    const { client, calls } = fakeClient({ ...PG_ANSWERS, impact_facts_refresh: { busy: 'no' } });
    const store = createSupabaseImpactStore(client, { source: () => 'facts' });
    await store.summary(SUMMARY_INPUT, true, NOW);
    expect(calls.map((c) => c.fn)).toEqual(['impact_facts_refresh', 'impact_summary']);
  });
});

// ── The routes in both modes: same body, same audit rows ────────────────

function appWith(role: string, mode: ImpactSource, client: SupabaseClient) {
  const app = express();
  app.use(express.json());
  app.use((req: Request, _res: Response, next: NextFunction) => {
    (req as unknown as { authUser: unknown }).authUser = { id: role === 'admin' ? ADMIN : INTERVIEWER, appRole: role };
    next();
  });
  const store = createSupabaseImpactStore(client, { source: () => mode });
  app.use('/api/impact', createImpactRouter({ store, progressEnabled: () => true, now: () => NOW }));
  return app;
}

async function capture(fn: () => Promise<unknown>): Promise<AuditEntry[]> {
  const entries: AuditEntry[] = [];
  const previous = getAuditSink();
  setAuditSink(async (e) => { entries.push(e); });
  try { await fn(); } finally { setAuditSink(previous); }
  return entries;
}

describe('the routes answer and audit the same in both modes', () => {
  it.each([
    ['admin', '/api/impact/summary?from=2026-09-01&to=2026-11-10'],
    ['admin', '/api/impact/candidates?step=hired'],
    ['interviewer', '/api/impact/summary'],
    ['admin', '/api/impact/candidates?verdict=select&outcome=r1&page=1&pageSize=50'],
    ['admin', '/api/impact/exclusions'],
  ])('%s %s', async (role, url) => {
    const results: Array<{ status: number; body: unknown; audits: unknown[]; fns: string[] }> = [];
    for (const mode of ['view', 'facts'] as const) {
      const { client, calls } = fakeClient({ ...PG_ANSWERS, impact_facts_refresh: IDLE });
      let res: request.Response | undefined;
      const audits = await capture(async () => { res = await request(appWith(role, mode, client)).get(url); });
      results.push({
        status: res!.status,
        body: res!.body,
        // Everything the audit row carries but the request's own correlation id and clock.
        audits: audits.map((a) => ({ ...a, correlationId: null, timestamp: null })),
        fns: calls.map((c) => c.fn),
      });
    }
    const [view, facts] = results;
    expect(view.status).toBe(200);
    expect(facts.status).toBe(view.status);
    expect(facts.body).toEqual(view.body);
    expect(facts.audits).toEqual(view.audits);
    expect(view.audits.length).toBe(1);
    expect(view.fns.some((f) => f.startsWith('impact_facts_') || f.endsWith('_v2'))).toBe(false);
    if (url.includes('/exclusions')) {
      // The per-mapping switch never reads the facts and never repairs.
      expect(facts.fns).toEqual(view.fns);
    } else {
      expect(facts.fns[0]).toBe('impact_facts_refresh');
      expect(facts.fns[1]).toMatch(/_v2$/);
    }
  });
});

// ── The read repair ──────────────────────────────────────────────────────

function scriptedStore(results: Array<ImpactRefreshResult | Error>): ImpactFactsStore & { refreshes: number } {
  const s = {
    refreshes: 0,
    async refresh(): Promise<ImpactRefreshResult> {
      const r = results[Math.min(s.refreshes, results.length - 1)];
      s.refreshes += 1;
      if (r instanceof Error) throw r;
      return r;
    },
    health: async () => ({}),
    compare: async () => ({}),
    markDrift: async () => 0,
    markAll: async () => 7,
  };
  return s;
}

describe('ensureImpactFactsFresh', () => {
  const opts = (budgetMs: number, clock: { t: number }) => ({
    budgetMs, batchSize: 200, busyRetryMs: 25, now: () => clock.t, sleep: async (ms: number) => { clock.t += ms; },
  });

  it('nothing pending after one pass: ready', async () => {
    const store = scriptedStore([IDLE]);
    expect(await ensureImpactFactsFresh(store, opts(1000, { t: 0 }))).toEqual({ ready: true, pending: 0, passes: 1 });
  });

  it('keeps passing while marks are claimed and pending, until none is left', async () => {
    const work = { ...IDLE, claimed: 200, links: 200, pending: 150 };
    const store = scriptedStore([work, { ...work, pending: 10 }, { ...IDLE, claimed: 10 }]);
    expect(await ensureImpactFactsFresh(store, opts(1000, { t: 0 }))).toEqual({ ready: true, pending: 0, passes: 3 });
  });

  it('is bounded by time: answers not ready with the pending count when the budget runs out', async () => {
    const clock = { t: 0 };
    const store = scriptedStore([{ ...IDLE, claimed: 200, pending: 900 }]);
    const slow = { ...opts(300, clock), now: () => { clock.t += 100; return clock.t; } };
    const r = await ensureImpactFactsFresh(store, slow);
    expect(r.ready).toBe(false);
    expect(r.pending).toBe(900);
    expect(r.passes).toBeLessThanOrEqual(3);
  });

  it('a busy lock is retried after a short wait, inside the budget', async () => {
    const clock = { t: 0 };
    const store = scriptedStore([{ ...IDLE, busy: true, pending: 4 }, { ...IDLE, busy: true, pending: 4 }, IDLE]);
    expect(await ensureImpactFactsFresh(store, opts(1000, clock))).toEqual({ ready: true, pending: 0, passes: 3 });
    expect(clock.t).toBe(50);
  });

  it('only backed-off marks left: stops at once (another pass cannot clear them)', async () => {
    const store = scriptedStore([{ ...IDLE, pending: 2 }]);
    expect(await ensureImpactFactsFresh(store, opts(1000, { t: 0 }))).toEqual({ ready: false, pending: 2, passes: 1 });
  });

  it('a budget of 0 still makes exactly one pass', async () => {
    const store = scriptedStore([{ ...IDLE, claimed: 5, pending: 5 }]);
    expect(await ensureImpactFactsFresh(store, opts(0, { t: 0 }))).toEqual({ ready: false, pending: 5, passes: 1 });
  });

  it('a failing refresh is not ready and never throws', async () => {
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    const store = scriptedStore([new Error('down')]);
    expect(await ensureImpactFactsFresh(store, opts(1000, { t: 0 }))).toEqual({ ready: false, pending: null, passes: 1 });
  });
});

describe('parseRefreshResult', () => {
  it('accepts the RPC answer and refuses anything else', () => {
    expect(parseRefreshResult({ ...IDLE, claimed: 3 })).toEqual({ ...IDLE, claimed: 3 });
    for (const bad of [null, [], 'x', { ...IDLE, busy: 1 }, { ...IDLE, pending: -1 }, { ...IDLE, written: 1.5 }, { busy: false }]) {
      expect(() => parseRefreshResult(bad)).toThrow(/impact_facts_refresh_rpc_error/);
    }
  });

  it('the store calls the five RPCs by name and never echoes a driver message', async () => {
    const { client, calls } = fakeClient({
      impact_facts_refresh: IDLE, impact_facts_health: { facts_rows: 1 }, impact_facts_compare: { missing: 0 },
      impact_facts_mark_drift: 2, impact_facts_mark_all: 3,
    });
    const store = createImpactFactsStore(client);
    expect(await store.refresh(50)).toEqual(IDLE);
    expect(await store.health()).toEqual({ facts_rows: 1 });
    expect(await store.compare()).toEqual({ missing: 0 });
    expect(await store.markDrift()).toBe(2);
    expect(await store.markAll()).toBe(3);
    expect(calls.map((c) => c.fn)).toEqual([
      'impact_facts_refresh', 'impact_facts_health', 'impact_facts_compare', 'impact_facts_mark_drift', 'impact_facts_mark_all',
    ]);
    const failing = createImpactFactsStore(fakeClient({}).client);
    await expect(failing.health()).rejects.toThrow('impact_facts_health_rpc_error');
    await expect(failing.health()).rejects.not.toThrow(/driver/);
  });
});

// ── The lane ─────────────────────────────────────────────────────────────

describe('the lane', () => {
  it('idle: one request, then none until the idle check is due', async () => {
    let t = 0;
    const store = scriptedStore([IDLE]);
    const tick = createImpactFactsLane(store, { batchSize: 200, idleCheckMs: 300_000, now: () => t });
    expect(await tick()).toBe(false);
    expect(store.refreshes).toBe(1);
    for (let i = 0; i < 4; i += 1) { t += 60_000; expect(await tick()).toBe(false); }
    expect(store.refreshes).toBe(1);
    t += 60_000;
    await tick();
    expect(store.refreshes).toBe(2);
  });

  it('while marks are left after real work it asks on every tick, then goes idle', async () => {
    let t = 0;
    const store = scriptedStore([
      { ...IDLE, claimed: 200, pending: 300 }, { ...IDLE, claimed: 200, pending: 100 }, { ...IDLE, claimed: 100, pending: 0 }, IDLE,
    ]);
    const tick = createImpactFactsLane(store, { batchSize: 200, idleCheckMs: 300_000, now: () => t });
    expect(await tick()).toBe(true);
    t += 2_000;
    expect(await tick()).toBe(true);
    t += 2_000;
    expect(await tick()).toBe(true);
    t += 2_000;
    expect(await tick()).toBe(false);
    expect(store.refreshes).toBe(3);
  });

  it('a busy answer is asked again on the next tick; a failure goes idle', async () => {
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    let t = 0;
    const store = scriptedStore([{ ...IDLE, busy: true, pending: 5 }, new Error('down'), IDLE]);
    const tick = createImpactFactsLane(store, { batchSize: 200, idleCheckMs: 300_000, now: () => t });
    expect(await tick()).toBe(false);
    t += 1_000;
    expect(await tick()).toBe(false);
    t += 1_000;
    await tick();
    expect(store.refreshes).toBe(2);
  });
});

// ── The runtime: built only when a switch asks for it ────────────────────

describe('the candidate-facts runtime carries the impact lane only with IMPACT_SOURCE=facts', () => {
  const list = (mode: CandidateFactsConfig['mode']): CandidateFactsConfig => ({ ...loadCandidateFactsConfig(), mode });
  const impact = (source: ImpactSource) => ({ ...loadImpactFactsConfig(), source });

  it('both defaults: no runtime at all', () => {
    const store = scriptedStore([IDLE]);
    expect(createCandidateFactsRuntime({ config: list('legacy'), impactConfig: impact('view'), impactStore: store })).toBeNull();
    vi.stubEnv('CANDIDATE_LIST_MODE', '');
    vi.stubEnv('IMPACT_SOURCE', '');
    expect(createCandidateFactsRuntime({ impactStore: store })).toBeNull();
    expect(store.refreshes).toBe(0);
  });

  it('facts alone: exactly one loop, the impact lane', async () => {
    const store = scriptedStore([IDLE]);
    const rt = createCandidateFactsRuntime({ config: list('legacy'), impactConfig: impact('facts'), impactStore: store })!;
    expect(rt.scheduler.health().loops.map((l) => l.name)).toEqual(['impact-facts-refresh']);
    expect(await rt.impactTick!()).toBe(false);
    expect(store.refreshes).toBe(1);
    await rt.stop();
  });

  it('the list on and view: the list loops only, no impact lane, no impact request', async () => {
    const store = scriptedStore([IDLE]);
    const rt = createCandidateFactsRuntime({ config: list('shadow'), impactConfig: impact('view'), impactStore: store })!;
    expect(rt.scheduler.health().loops.map((l) => l.name)).toEqual(['candidate-facts-refresh', 'candidate-facts-drift']);
    expect(rt.impactTick).toBeNull();
    await rt.stop();
    expect(store.refreshes).toBe(0);
  });

  it('both on: the three loops', async () => {
    const rt = createCandidateFactsRuntime({ config: list('server'), impactConfig: impact('facts'), impactStore: scriptedStore([IDLE]) })!;
    expect(rt.scheduler.health().loops.map((l) => l.name))
      .toEqual(['candidate-facts-refresh', 'candidate-facts-drift', 'impact-facts-refresh']);
    await rt.stop();
  });
});

// ── The operator scripts ─────────────────────────────────────────────────

describe('impact-facts-warm', () => {
  it('parses its options and refuses anything else', () => {
    expect(parseWarmArgs([])).toEqual({ batch: 200, budgetMs: 120_000, pauseMs: 100, markAll: false, health: false });
    expect(parseWarmArgs(['--batch', '500', '--budget-ms', '60000', '--pause-ms', '0', '--mark-all']))
      .toEqual({ batch: 500, budgetMs: 60_000, pauseMs: 0, markAll: true, health: false });
    expect(parseWarmArgs(['--health'])).toMatchObject({ health: true });
    for (const bad of [['--batch', '0'], ['--batch', '1001'], ['--budget-ms', '10'], ['--pause-ms', 'x'], ['--from', '1']]) {
      expect(typeof parseWarmArgs(bad)).toBe('string');
    }
  });

  it('drains in bounded passes until nothing is pending, counting only', async () => {
    const work = { ...IDLE, claimed: 200, links: 200, written: 200, pending: 1 };
    const store = scriptedStore([work, work, { ...IDLE, claimed: 1, links: 1, written: 1 }]);
    const r = await warmImpactFacts(store, { batch: 200, budgetMs: 60_000, pauseMs: 0, markAll: true, now: () => 0, sleep: async () => {} });
    expect(r).toMatchObject({ marked: 7, passes: 3, claimed: 401, written: 401, pending: 0, done: true });
  });

  it('stops when only backed-off marks are left, or when the budget runs out (resume by running again)', async () => {
    const stuck = await warmImpactFacts(scriptedStore([{ ...IDLE, pending: 2 }]),
      { batch: 200, budgetMs: 60_000, pauseMs: 0, markAll: false, now: () => 0, sleep: async () => {} });
    expect(stuck).toMatchObject({ passes: 1, pending: 2, done: false });
    let t = 0;
    const long = await warmImpactFacts(scriptedStore([{ ...IDLE, claimed: 200, pending: 9_000 }]),
      { batch: 200, budgetMs: 1_000, pauseMs: 100, markAll: false, now: () => t, sleep: async (ms) => { t += ms; } });
    expect(long.done).toBe(false);
    expect(long.passes).toBe(11);
  });
});

describe('impact-facts-compare', () => {
  it('parses --repair only', () => {
    expect(parseCompareArgs([])).toEqual({ repair: false });
    expect(parseCompareArgs(['--repair'])).toEqual({ repair: true });
    expect(typeof parseCompareArgs(['--fix'])).toBe('string');
  });

  it('clean means nothing missing, extra or different', () => {
    expect(compareIsClean({ missing: 0, extra: 0, mismatched_rows: 0 })).toBe(true);
    expect(compareIsClean({ missing: 0, extra: 1, mismatched_rows: 0 })).toBe(false);
    expect(compareIsClean({ missing: 0, extra: 0, mismatched_rows: 2 })).toBe(false);
    expect(compareIsClean({})).toBe(false);
  });
});
