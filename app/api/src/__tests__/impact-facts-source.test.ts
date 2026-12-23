/**
 * The Business impact read model's switch, gate, read repair, lane and operator scripts (M045 S12).
 *
 * Zero network: a fake Supabase client records every RPC and answers what Postgres answered on the
 * 0140 fixture (fixtures/impact-postgres.json); the stored facts are proven equal to the view on real
 * Postgres by app/supabase/tests/impact_application_facts_assert.sql, which is why the same fixture
 * answer stands for the v2 functions here.
 *
 * Pins:
 *   - IMPACT_SOURCE: unset / `view` / `facts` / anything else (= view, one warn line per process);
 *   - `view` (the default) makes exactly today's calls, with today's arguments, and NO other
 *     database request;
 *   - `facts` on an UNARMED database is `view` plus one cached armed read (at most once a minute),
 *     logged once per change of state; armed, the gate's repair runs first, then the `_v2` function
 *     with the SAME arguments when nothing is pending, the 0140 function otherwise;
 *   - the routes answer the same body and write the same audit rows in both modes;
 *   - the repair is ONE promise per process, raced against each read's deadline, waits 150 to 250 ms
 *     while another claim is live, and stops when only backed-off marks are left;
 *   - the lane does nothing unarmed, is silent when idle, runs the drift check hourly, logs failed
 *     marks as a count; the runtime is built only when a switch asks for it;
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
import {
  createArmedCache,
  createImpactFactsLane,
  createImpactFactsRepairer,
  runPass,
} from '../lib/impact-facts/refresher.js';
import {
  createImpactFactsStore,
  parseApply,
  parseClaim,
  type ImpactApply,
  type ImpactArmed,
  type ImpactClaim,
  type ImpactFactsStore,
} from '../lib/impact-facts/store.js';
import { createImpactFactsShared, resetSharedImpactFactsForTests } from '../lib/impact-facts/gate.js';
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
// A made-up claim id, built from parts.
const CLAIM_ID = ['7f120000', '0000', '4000', '8000', '0000000000aa'].join('-');
const clone = <T>(v: T): T => JSON.parse(JSON.stringify(v)) as T;

// RPC answers as Postgres writes them (snake_case).
const CLAIM_NONE = { busy: false, token: null, marks: 0, links: 0, retry: false, expired: 0, failed_before: 0, pending: false };
const CLAIM_ONE = { ...CLAIM_NONE, token: CLAIM_ID, marks: 1, links: 3, pending: true };
const APPLY_OK = { status: 'ok', links: 3, written: 1, removed: 0, failed: 0, pending: false };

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
  resetSharedImpactFactsForTests();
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
});

describe('facts', () => {
  it('UNARMED: the view, after one armed read shared by every request for a minute, logged once', async () => {
    vi.stubEnv('IMPACT_SOURCE', 'facts');
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const { client, calls } = fakeClient({ ...PG_ANSWERS, impact_facts_armed: 'none' });
    const store = createSupabaseImpactStore(client);
    await store.summary(SUMMARY_INPUT, true, NOW);
    await store.candidates(CANDIDATES_INPUT, true, NOW);
    await store.summary(SUMMARY_INPUT, true, NOW);
    expect(calls.map((c) => c.fn)).toEqual(['impact_facts_armed', 'impact_summary', 'impact_candidates', 'impact_summary']);
    expect(calls[1].args).toEqual(SUMMARY_ARGS);
    const lines = warn.mock.calls.map((c) => String(c[0]));
    expect(lines.filter((l) => l.includes('impact_facts_not_armed')).length).toBe(1);
    expect(lines.some((l) => l.includes('impact_facts_fallback'))).toBe(false);
  });

  it.each(['some', 'none'] as const)('armed state %s is not armed', async (state) => {
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    const { client, calls } = fakeClient({ ...PG_ANSWERS, impact_facts_armed: state, impact_facts_claim: CLAIM_NONE });
    await createSupabaseImpactStore(client, { source: () => 'facts' }).summary(SUMMARY_INPUT, true, NOW);
    expect(calls.map((c) => c.fn)).toEqual(['impact_facts_armed', 'impact_summary']);
  });

  it('ARMED: the repair first, then the _v2 functions with the same arguments', async () => {
    vi.stubEnv('IMPACT_SOURCE', 'facts');
    vi.spyOn(console, 'info').mockImplementation(() => {});
    vi.spyOn(process.stdout, 'write').mockImplementation(() => true);
    const { client, calls } = fakeClient({ ...PG_ANSWERS, impact_facts_armed: 'all', impact_facts_claim: CLAIM_NONE });
    const store = createSupabaseImpactStore(client);
    await store.summary(SUMMARY_INPUT, true, NOW);
    await store.candidates(CANDIDATES_INPUT, true, NOW);
    expect(calls).toEqual([
      { fn: 'impact_facts_armed', args: {} },
      { fn: 'impact_facts_claim', args: { p_max_links: 200, p_lease_seconds: 60, p_max_marks: 200 } },
      { fn: 'impact_summary_v2', args: SUMMARY_ARGS },
      { fn: 'impact_facts_claim', args: { p_max_links: 200, p_lease_seconds: 60, p_max_marks: 200 } },
      { fn: 'impact_candidates_v2', args: CANDIDATES_ARGS },
    ]);
  });

  it('ARMED with only backed-off marks left: the view, logged as a reason', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    vi.spyOn(process.stdout, 'write').mockImplementation(() => true);
    const { client, calls } = fakeClient({
      ...PG_ANSWERS, impact_facts_armed: 'all', impact_facts_claim: { ...CLAIM_NONE, pending: true },
    });
    await createSupabaseImpactStore(client, { source: () => 'facts' }).summary(SUMMARY_INPUT, true, NOW);
    expect(calls.map((c) => c.fn)).toEqual(['impact_facts_armed', 'impact_facts_claim', 'impact_summary']);
    expect(warn.mock.calls.map((c) => String(c[0])).some((l) => l.includes('impact_facts_fallback') && l.includes('pending'))).toBe(true);
  });

  it('a failing gate falls back to the view, never to an error', async () => {
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    const { client, calls } = fakeClient(PG_ANSWERS);
    const store = createSupabaseImpactStore(client, { source: () => 'facts', freshen: async () => { throw new Error('x'); } });
    expect((await store.candidates(CANDIDATES_INPUT, true, NOW)).status).toBe('ok');
    expect(calls.map((c) => c.fn)).toEqual(['impact_candidates']);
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

describe('the routes answer and audit the same in both modes (armed and fresh)', () => {
  it.each([
    ['admin', '/api/impact/summary?from=2026-09-01&to=2026-11-10'],
    ['admin', '/api/impact/candidates?step=hired'],
    ['admin', '/api/impact/summary'],
    ['admin', '/api/impact/candidates?verdict=select&outcome=r1&page=1&pageSize=50'],
    ['admin', '/api/impact/exclusions'],
  ])('%s %s', async (role, url) => {
    vi.spyOn(process.stdout, 'write').mockImplementation(() => true);
    const results: Array<{ status: number; body: unknown; audits: unknown[]; fns: string[] }> = [];
    for (const mode of ['view', 'facts'] as const) {
      resetSharedImpactFactsForTests();
      const { client, calls } = fakeClient({ ...PG_ANSWERS, impact_facts_armed: 'all', impact_facts_claim: CLAIM_NONE });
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
      expect(facts.fns).toEqual(view.fns);
    } else {
      expect(facts.fns).toEqual(['impact_facts_armed', 'impact_facts_claim', expect.stringMatching(/_v2$/)]);
    }
  });

  it.each(['view', 'facts'] as const)('%s: an interviewer is refused and the database is not asked (the page is hidden from them, M056)', async (mode) => {
    vi.spyOn(process.stdout, 'write').mockImplementation(() => true);
    resetSharedImpactFactsForTests();
    const { client, calls } = fakeClient({ ...PG_ANSWERS, impact_facts_armed: 'all', impact_facts_claim: CLAIM_NONE });
    for (const url of ['/api/impact/summary', '/api/impact/candidates?step=hired', '/api/impact/exclusions']) {
      const res = await request(appWith('interviewer', mode, client)).get(url);
      expect(res.status, url).toBe(403);
    }
    expect(calls).toEqual([]);
  });
});

// ── The armed cache, a pass, the shared repair ───────────────────────────

/** A store whose claim / apply answers follow a script; counts every call. */
function scriptedStore(opts: {
  armed?: ImpactArmed | Error;
  claims?: Array<ImpactClaim | Error>;
  applies?: Array<ImpactApply | Error>;
  drift?: Record<string, unknown> | Error;
}) {
  const n = { armed: 0, claim: 0, apply: 0, drift: 0 };
  const pick = <T>(list: Array<T | Error>, i: number): T => {
    const v = list[Math.min(i, list.length - 1)];
    if (v instanceof Error) throw v;
    return v;
  };
  const store: ImpactFactsStore = {
    armed: async () => { n.armed += 1; const a = opts.armed ?? 'all'; if (a instanceof Error) throw a; return a; },
    claim: async () => pick(opts.claims ?? [parseClaim(CLAIM_NONE)], n.claim++),
    apply: async () => pick(opts.applies ?? [parseApply(APPLY_OK)], n.apply++),
    health: async () => ({}),
    compare: async () => ({}),
    markDrift: async () => { n.drift += 1; const d = opts.drift ?? { status: 'ok', drifted: 0, marked: 0 }; if (d instanceof Error) throw d; return d; },
    markAll: async () => ({ status: 'ok', marked: 7 }),
    arm: async () => ({ status: 'armed' }),
    disarm: async () => ({ status: 'disarmed' }),
  };
  return { store, n };
}

const claim = (o: Partial<Extract<ImpactClaim, { busy: false }>> = {}): ImpactClaim => ({ ...parseClaim(CLAIM_NONE), ...o } as ImpactClaim);
const apply = (o: Partial<ImpactApply> = {}): ImpactApply => ({ ...parseApply(APPLY_OK), ...o });

describe('the armed cache', () => {
  it('only all is armed; one read per minute; a failed read is not armed', async () => {
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    vi.spyOn(process.stdout, 'write').mockImplementation(() => true);
    let t = 0;
    for (const [state, expected] of [['all', true], ['some', false], ['none', false], [new Error('x'), false]] as const) {
      const { store, n } = scriptedStore({ armed: state });
      const cache = createArmedCache(store, { ttlMs: 60_000, now: () => t });
      expect(await cache.isArmed()).toBe(expected);
      expect(await cache.isArmed()).toBe(expected);
      t += 59_000;
      await cache.isArmed();
      expect(n.armed).toBe(1);
      t += 2_000;
      await cache.isArmed();
      expect(n.armed).toBe(2);
    }
  });

  it('concurrent requests share one read', async () => {
    const { store, n } = scriptedStore({ armed: 'all' });
    vi.spyOn(process.stdout, 'write').mockImplementation(() => true);
    const cache = createArmedCache(store, { ttlMs: 60_000 });
    await Promise.all([cache.isArmed(), cache.isArmed(), cache.isArmed()]);
    expect(n.armed).toBe(1);
  });
});

describe('runPass', () => {
  it('nothing claimable: one claim, no apply', async () => {
    const { store, n } = scriptedStore({});
    expect(await runPass(store, 200, 60)).toMatchObject({ busy: false, claimed: false, pending: false, failed: false });
    expect(n).toMatchObject({ claim: 1, apply: 0 });
  });

  it('claimed: the apply follows with the token', async () => {
    const { store, n } = scriptedStore({ claims: [claim({ token: CLAIM_ID, marks: 1, links: 3, pending: true })] });
    expect(await runPass(store, 200, 60)).toMatchObject({ claimed: true, links: 3, pending: false, failed: false });
    expect(n.apply).toBe(1);
  });

  it('busy: nothing else; a failed apply or call is a failed pass, never a throw', async () => {
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    expect(await runPass(scriptedStore({ claims: [{ busy: true }] }).store, 200, 60)).toMatchObject({ busy: true, failed: false });
    const failedApply = scriptedStore({ claims: [claim({ token: CLAIM_ID, marks: 2 })], applies: [apply({ status: 'failed', failed: 2, pending: true })] });
    expect(await runPass(failedApply.store, 200, 60)).toMatchObject({ claimed: true, failed: true });
    expect(await runPass(scriptedStore({ claims: [new Error('down')] }).store, 200, 60)).toMatchObject({ failed: true, claimed: false });
    expect(await runPass(scriptedStore({ claims: [claim({ token: CLAIM_ID })], applies: [new Error('down')] }).store, 200, 60))
      .toMatchObject({ failed: true, claimed: true });
  });
});

describe('the shared read repair', () => {
  const opts = (clock: { t: number }, sleeps: number[]) => ({
    maxLinks: 200, leaseSeconds: 60, busyRetryMs: 150, busyRetryJitterMs: 100,
    now: () => clock.t, sleep: async (ms: number) => { sleeps.push(ms); clock.t += ms; }, random: () => 0.5,
  });

  it('ready when the last pass leaves nothing pending', async () => {
    const { store } = scriptedStore({ claims: [claim({ token: CLAIM_ID, pending: true }), claim()], applies: [apply({ pending: true })] });
    const r = createImpactFactsRepairer(store, opts({ t: 0 }, []));
    expect(await r.fresh(1000)).toEqual({ ready: true, reason: 'ok' });
  });

  it('a live claim elsewhere: waits 150 to 250 ms between asks, never 25', async () => {
    const sleeps: number[] = [];
    const { store } = scriptedStore({ claims: [{ busy: true }, { busy: true }, claim()] });
    const r = createImpactFactsRepairer(store, opts({ t: 0 }, sleeps));
    expect(await r.fresh(1000)).toEqual({ ready: true, reason: 'ok' });
    expect(sleeps).toEqual([200, 200]);
  });

  it('only backed-off marks left: not ready at once (pending)', async () => {
    const { store, n } = scriptedStore({ claims: [claim({ pending: true })] });
    expect(await createImpactFactsRepairer(store, opts({ t: 0 }, [])).fresh(1000)).toEqual({ ready: false, reason: 'pending' });
    expect(n.claim).toBe(1);
  });

  it('one repair per process: concurrent reads share it', async () => {
    let release: () => void = () => {};
    const gate = new Promise<void>((r) => { release = r; });
    const { store, n } = scriptedStore({});
    const slow: ImpactFactsStore = { ...store, claim: async (a, b) => { await gate; return store.claim(a, b); } };
    const r = createImpactFactsRepairer(slow, opts({ t: 0 }, []));
    const all = Promise.all([r.fresh(5000), r.fresh(5000), r.fresh(5000)]);
    release();
    expect(await all).toEqual([{ ready: true, reason: 'ok' }, { ready: true, reason: 'ok' }, { ready: true, reason: 'ok' }]);
    expect(n.claim).toBe(1);
  });

  it('the deadline is real: the read answers at it, the pass finishes in the background, no new one starts', async () => {
    vi.useFakeTimers();
    try {
      let release: () => void = () => {};
      const gate = new Promise<void>((r) => { release = r; });
      const { store, n } = scriptedStore({});
      const slow: ImpactFactsStore = { ...store, claim: async (a, b) => { await gate; return store.claim(a, b); } };
      const r = createImpactFactsRepairer(slow, { maxLinks: 200, leaseSeconds: 60, busyRetryMs: 150, busyRetryJitterMs: 100 });
      const first = r.fresh(300);
      await vi.advanceTimersByTimeAsync(300);
      expect(await first).toEqual({ ready: false, reason: 'deadline' });
      const second = r.fresh(300);
      await vi.advanceTimersByTimeAsync(300);
      expect(await second).toEqual({ ready: false, reason: 'deadline' });
      release();
      await vi.runAllTimersAsync();
      expect(n.claim).toBe(1);
    } finally {
      vi.useRealTimers();
    }
  });

  it('a failed pass is not ready and never throws', async () => {
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    const { store } = scriptedStore({ claims: [new Error('down')] });
    expect(await createImpactFactsRepairer(store, opts({ t: 0 }, [])).fresh(1000)).toEqual({ ready: false, reason: 'error' });
  });
});

describe('the store parses the RPC answers and never echoes a driver message', () => {
  it('claim, apply', () => {
    expect(parseClaim({ busy: true })).toEqual({ busy: true });
    expect(parseClaim(CLAIM_ONE)).toMatchObject({ busy: false, token: CLAIM_ID, marks: 1, failedBefore: 0, pending: true });
    expect(parseApply(APPLY_OK)).toEqual({ status: 'ok', links: 3, written: 1, removed: 0, failed: 0, pending: false });
    for (const bad of [null, [], { ...CLAIM_NONE, marks: -1 }, { ...CLAIM_NONE, token: 5 }, { ...CLAIM_NONE, pending: 'no' }]) {
      expect(() => parseClaim(bad)).toThrow(/impact_facts_claim_rpc_error/);
    }
    for (const bad of [null, { ...APPLY_OK, status: 'maybe' }, { ...APPLY_OK, written: 1.5 }]) {
      expect(() => parseApply(bad)).toThrow(/impact_facts_apply_rpc_error/);
    }
  });

  it('calls each RPC by name', async () => {
    const { client, calls } = fakeClient({
      impact_facts_armed: 'all', impact_facts_claim: CLAIM_ONE, impact_facts_apply: APPLY_OK, impact_facts_health: { facts_rows: 1 },
      impact_facts_compare: { missing: 0 }, impact_facts_mark_drift: { drifted: 0 }, impact_facts_mark_all: { marked: 3 },
      impact_facts_arm: { status: 'armed' }, impact_facts_disarm: { status: 'disarmed' },
    });
    const store = createImpactFactsStore(client);
    expect(await store.armed()).toBe('all');
    await store.claim(200, 60);
    await store.apply(CLAIM_ID);
    await store.health();
    await store.compare();
    await store.markDrift(10);
    await store.markAll();
    await store.arm();
    await store.disarm();
    expect(calls.map((c) => c.fn)).toEqual([
      'impact_facts_armed', 'impact_facts_claim', 'impact_facts_apply', 'impact_facts_health', 'impact_facts_compare',
      'impact_facts_mark_drift', 'impact_facts_mark_all', 'impact_facts_arm', 'impact_facts_disarm',
    ]);
    expect(calls[2].args).toEqual({ p_token: CLAIM_ID });
    expect(calls[5].args).toEqual({ p_limit: 10 });
    const failing = createImpactFactsStore(fakeClient({ impact_facts_armed: 'maybe' }).client);
    await expect(failing.armed()).rejects.toThrow('impact_facts_armed_rpc_error');
    await expect(failing.health()).rejects.not.toThrow(/driver/);
  });
});

// ── The lane ─────────────────────────────────────────────────────────────

describe('the lane', () => {
  const laneOpts = (now: () => number) => ({ maxLinks: 200, leaseSeconds: 60, idleCheckMs: 300_000, driftEveryMs: 3_600_000, driftLimit: 10_000, now });

  it('unarmed: no claim, no drift, ever (only the shared armed read)', async () => {
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    let t = 0;
    const { store, n } = scriptedStore({ armed: 'none' });
    const tick = createImpactFactsLane(store, createArmedCache(store, { ttlMs: 60_000, now: () => t }), laneOpts(() => t));
    for (let i = 0; i < 10; i += 1) { expect(await tick()).toBe(false); t += 3_600_000; }
    expect(n).toMatchObject({ claim: 0, apply: 0, drift: 0 });
  });

  it('armed and idle: one claim, then none until the idle check is due', async () => {
    vi.spyOn(process.stdout, 'write').mockImplementation(() => true);
    let t = 0;
    const { store, n } = scriptedStore({});
    const tick = createImpactFactsLane(store, createArmedCache(store, { ttlMs: 60_000, now: () => t }), laneOpts(() => t));
    expect(await tick()).toBe(false);
    for (let i = 0; i < 4; i += 1) { t += 60_000; await tick(); }
    expect(n.claim).toBe(1);
    t += 60_000;
    await tick();
    expect(n.claim).toBe(2);
  });

  it('while marks are left after real work it asks on every tick', async () => {
    vi.spyOn(process.stdout, 'write').mockImplementation(() => true);
    let t = 0;
    const { store, n } = scriptedStore({
      claims: [claim({ token: CLAIM_ID }), claim({ token: CLAIM_ID }), claim()],
      applies: [apply({ pending: true }), apply({ pending: false })],
    });
    const tick = createImpactFactsLane(store, createArmedCache(store, { ttlMs: 60_000, now: () => t }), laneOpts(() => t));
    expect(await tick()).toBe(true);
    t += 2_000;
    expect(await tick()).toBe(true);
    t += 2_000;
    expect(await tick()).toBe(false);
    expect(n.claim).toBe(2);
  });

  it('the drift check runs hourly while armed, counted in the log', async () => {
    const info = vi.spyOn(console, 'info').mockImplementation(() => {});
    const out = vi.spyOn(process.stdout, 'write').mockImplementation(() => true);
    let t = 0;
    const { store, n } = scriptedStore({ drift: { status: 'ok', drifted: 2, marked: 2 } });
    const tick = createImpactFactsLane(store, createArmedCache(store, { ttlMs: 60_000, now: () => t }), laneOpts(() => t));
    await tick();
    expect(n.drift).toBe(0);
    t += 3_600_000;
    await tick();
    expect(n.drift).toBe(1);
    t += 60_000;
    await tick();
    expect(n.drift).toBe(1);
    const lines = [...info.mock.calls, ...out.mock.calls].map((c) => String(c[0]));
    expect(lines.some((l) => l.includes('impact_facts_drift') && l.includes('drifted:2:marked:2'))).toBe(true);
  });

  it('logs the marks that failed before, as a count, when it changes', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    vi.spyOn(process.stdout, 'write').mockImplementation(() => true);
    let t = 0;
    const { store } = scriptedStore({ claims: [claim({ failedBefore: 3, pending: true })] });
    const tick = createImpactFactsLane(store, createArmedCache(store, { ttlMs: 60_000, now: () => t }), { ...laneOpts(() => t), idleCheckMs: 0 });
    await tick();
    t += 1;
    await tick();
    const lines = warn.mock.calls.map((c) => String(c[0])).filter((l) => l.includes('marks_failed_before:3'));
    expect(lines.length).toBe(1);
  });
});

// ── The runtime: built only when a switch asks for it ────────────────────

describe('the candidate-facts runtime carries the impact lane only with IMPACT_SOURCE=facts', () => {
  const list = (mode: CandidateFactsConfig['mode']): CandidateFactsConfig => ({ ...loadCandidateFactsConfig(), mode });
  const impact = (source: ImpactSource) => ({ ...loadImpactFactsConfig(), source });

  it('both defaults: no runtime at all', () => {
    const { store, n } = scriptedStore({});
    expect(createCandidateFactsRuntime({ config: list('legacy'), impactConfig: impact('view'), impactStore: store })).toBeNull();
    vi.stubEnv('CANDIDATE_LIST_MODE', '');
    vi.stubEnv('IMPACT_SOURCE', '');
    expect(createCandidateFactsRuntime({ impactStore: store })).toBeNull();
    expect(n).toMatchObject({ armed: 0, claim: 0 });
  });

  it('facts alone: exactly one loop, the impact lane', async () => {
    vi.spyOn(process.stdout, 'write').mockImplementation(() => true);
    const { store, n } = scriptedStore({});
    const rt = createCandidateFactsRuntime({ config: list('legacy'), impactConfig: impact('facts'), impactStore: store })!;
    expect(rt.scheduler.health().loops.map((l) => l.name)).toEqual(['impact-facts-refresh']);
    expect(await rt.impactTick!()).toBe(false);
    expect(n).toMatchObject({ armed: 1, claim: 1 });
    await rt.stop();
  });

  it('the list on and view: the list loops only, no impact lane, no impact request', async () => {
    const { store, n } = scriptedStore({});
    const rt = createCandidateFactsRuntime({ config: list('shadow'), impactConfig: impact('view'), impactStore: store })!;
    expect(rt.scheduler.health().loops.map((l) => l.name)).toEqual(['candidate-facts-refresh', 'candidate-facts-drift']);
    expect(rt.impactTick).toBeNull();
    await rt.stop();
    expect(n).toMatchObject({ armed: 0, claim: 0 });
  });

  it('both on: the three loops', async () => {
    const rt = createCandidateFactsRuntime({ config: list('server'), impactConfig: impact('facts'), impactStore: scriptedStore({}).store })!;
    expect(rt.scheduler.health().loops.map((l) => l.name))
      .toEqual(['candidate-facts-refresh', 'candidate-facts-drift', 'impact-facts-refresh']);
    await rt.stop();
  });

  it('the shared gate reads the armed state once for the lane and the routes', async () => {
    vi.spyOn(process.stdout, 'write').mockImplementation(() => true);
    const { store, n } = scriptedStore({});
    const shared = createImpactFactsShared(store, impact('facts'));
    await shared.gate.check();
    await shared.armed.isArmed();
    expect(n.armed).toBe(1);
  });
});

// ── The operator scripts ─────────────────────────────────────────────────

describe('impact-facts-warm', () => {
  it('parses its options and refuses anything else', () => {
    expect(parseWarmArgs([])).toEqual({ action: 'drain', maxLinks: 200, budgetMs: 120_000, pauseMs: 100, markAll: false });
    expect(parseWarmArgs(['--arm', '--max-links', '500', '--budget-ms', '60000', '--pause-ms', '0']))
      .toEqual({ action: 'arm', maxLinks: 500, budgetMs: 60_000, pauseMs: 0, markAll: false });
    expect(parseWarmArgs(['--health'])).toMatchObject({ action: 'health' });
    expect(parseWarmArgs(['--disarm'])).toMatchObject({ action: 'disarm' });
    expect(parseWarmArgs(['--mark-all'])).toMatchObject({ action: 'drain', markAll: true });
    for (const bad of [['--max-links', '0'], ['--max-links', '5001'], ['--budget-ms', '10'], ['--pause-ms', 'x'], ['--from', '1'],
                       ['--arm', '--disarm'], ['--health', '--arm'], ['--disarm', '--mark-all']]) {
      expect(typeof parseWarmArgs(bad)).toBe('string');
    }
  });

  it('refuses to drain an unarmed database', async () => {
    const { store, n } = scriptedStore({ armed: 'none' });
    const r = await warmImpactFacts(store, { maxLinks: 200, leaseSeconds: 60, budgetMs: 60_000, pauseMs: 0, markAll: true, now: () => 0 });
    expect(r).toMatchObject({ armed: 'none', passes: 0, done: false, marked: 0 });
    expect(n.claim).toBe(0);
  });

  it('drains in bounded passes until nothing is pending', async () => {
    const { store } = scriptedStore({
      claims: [claim({ token: CLAIM_ID }), claim({ token: CLAIM_ID }), claim({ token: CLAIM_ID })],
      applies: [apply({ links: 200, pending: true }), apply({ links: 200, pending: true }), apply({ links: 1, pending: false })],
    });
    const r = await warmImpactFacts(store, { maxLinks: 200, leaseSeconds: 60, budgetMs: 60_000, pauseMs: 0, markAll: true, now: () => 0, sleep: async () => {} });
    expect(r).toMatchObject({ armed: 'all', marked: 7, passes: 3, links: 401, pending: false, done: true });
  });

  it('stops when only backed-off marks are left, or when the budget runs out (resume by running again)', async () => {
    const stuck = await warmImpactFacts(scriptedStore({ claims: [claim({ pending: true })] }).store,
      { maxLinks: 200, leaseSeconds: 60, budgetMs: 60_000, pauseMs: 0, markAll: false, now: () => 0, sleep: async () => {} });
    expect(stuck).toMatchObject({ passes: 1, pending: true, done: false });
    let t = 0;
    const long = await warmImpactFacts(
      scriptedStore({ claims: [claim({ token: CLAIM_ID })], applies: [apply({ pending: true })] }).store,
      { maxLinks: 200, leaseSeconds: 60, budgetMs: 1_000, pauseMs: 100, markAll: false, now: () => t, sleep: async (ms) => { t += ms; } },
    );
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

  it('clean means armed and nothing missing, extra or different', () => {
    expect(compareIsClean({ armed: 'all', missing: 0, extra: 0, mismatched_rows: 0 })).toBe(true);
    expect(compareIsClean({ armed: 'none', missing: 0, extra: 0, mismatched_rows: 0 })).toBe(false);
    expect(compareIsClean({ armed: 'all', missing: 0, extra: 1, mismatched_rows: 0 })).toBe(false);
    expect(compareIsClean({ armed: 'all', missing: 0, extra: 0, mismatched_rows: 2 })).toBe(false);
    expect(compareIsClean({})).toBe(false);
  });
});
