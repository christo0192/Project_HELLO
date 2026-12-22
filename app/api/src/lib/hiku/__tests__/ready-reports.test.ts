/**
 * Ready-made reports (ready-reports/, tools/ready-report-tools.ts): report.daily_funnel and the card the app
 * draws. Invented counts only. Held here: the card's checks, the fixed queries (compiled by the reads layer's
 * own compiler and passed through its SQL check, for every scope), every definition's number and share, a
 * figure that cannot be read being null (never estimated), the tool's switches, limits and busy-reader retry,
 * what the model sees (every figure on the card, percentages declared, no job title outside an untrusted
 * block), the stored-transcript text, and that the numbers guard lets the report's figures through and still
 * stops an invented one.
 */

import { describe, expect, it, vi } from 'vitest';
import { checkGrounding, HikuAllowedNumbers } from '../guards/grounding.js';
import { compileHikuQuery } from '../reads/query.js';
import { checkCompiledSql } from '../reads/sql-check.js';
import { buildTableReportCard, isTableReportCard, tableReportTranscript } from '../ready-reports/card.js';
import { buildDailyFunnel, dailyFunnelReport, dailyFunnelSpecs, PERSON_OUTCOMES, sharePercent } from '../ready-reports/daily-funnel.js';
import { HIKU_READY_REPORTS } from '../ready-reports/index.js';
import type { HikuReadyReportEnv, ReadyQueryAnswer } from '../ready-reports/types.js';
import { buildSystemPrompt, loadSystemPromptText } from '../render.js';
import { HIKU_CANDIDATE_ROUTES } from '../tools/candidate-tools.js';
import { READY_QUERY_TRIES, READY_REPORTS_PER_TURN, createReadyReportTools, shapeReadyReport } from '../tools/ready-report-tools.js';
import { HikuToolRegistry, type HikuHandlerResult, type HikuToolContext } from '../tools/registry.js';
import { createHikuToolSet } from '../tools/tool-set.js';

// 2026-12-22 18:40 IST.
const NOW = Date.parse('2026-12-22T13:10:00.000Z');
const DAY = '2026-12-22';
const JOB = 'ffffffff-6666-4666-8666-000000000001';
const JOB2 = 'ffffffff-6666-4666-8666-000000000005';
const AGENT = 'aaaaaaaa-1111-4111-8111-000000000001';

function ctx(over: Partial<HikuToolContext> = {}): HikuToolContext {
  return {
    userId: 'user-1', role: 'admin', conversationId: 'conv-1', turnId: 'turn-1', step: 0, idx: 0, callId: 'call-1',
    signal: new AbortController().signal, ...over,
  };
}

interface Plan {
  db?: Partial<Record<'imported' | 'dialled' | 'connected', ReadyQueryAnswer>>;
  scored?: HikuHandlerResult;
  totals?: Partial<Record<'accepted' | 'rejected' | 'pending' | 'advanced' | 'hired', number | null | HikuHandlerResult>>;
  jobs?: HikuHandlerResult;
  role?: HikuHandlerResult;
}

const count = (n: number): ReadyQueryAnswer => ({ ok: true, rows: [{ count_distinct_candidate_id: n }] });
const SCORED_OK: HikuHandlerResult = { status: 'ok', raw: { counts: { total: 20, advance: 6, hold: 7, reject: 5, none: 1, withheld: 1 } } };
const JOBS: HikuHandlerResult = { status: 'ok', raw: { jobs: [{ id: JOB, name: 'Sales Program Advisor US', status: 'enabled' }, { id: JOB2, name: 'Program Advisor - US (AI Programs)', status: 'enabled' }] } };

/** A fake env over a plan; records every query and route call. */
function fakeEnv(plan: Plan = {}) {
  const queries: unknown[] = [];
  const routes: Array<{ template: string; args?: { params?: Record<string, string>; query?: Record<string, string>; body?: unknown } }> = [];
  const db = { imported: count(61), dialled: count(48), connected: count(31), ...plan.db };
  const totals = { accepted: 9, rejected: 4, pending: 120, advanced: 5, hired: 3, ...plan.totals };
  const env: HikuReadyReportEnv = {
    ctx: ctx(),
    now: NOW,
    async query(spec) {
      queries.push(spec);
      const s = spec as { from: string; where?: Array<{ column: string }> };
      if (s.from === 'applications') return db.imported;
      return s.where?.some((w) => w.column === 'outcome_class') ? db.connected : db.dialled;
    },
    async route(route, args) {
      routes.push({ template: route.template, args });
      if (route.template === HIKU_CANDIDATE_ROUTES.scored.template) return plan.scored ?? SCORED_OK;
      if (route.template === HIKU_CANDIDATE_ROUTES.ashbyJobs.template) return plan.jobs ?? JOBS;
      if (route.template === '/api/roles/:id') return plan.role ?? { status: 'ok', raw: { id: AGENT, title: 'Sales Program Advisor US' } };
      const b = (args?.body ?? {}) as Record<string, string>;
      const key = b.ta === 'pending' ? 'pending' : b.group === 'advanced' ? 'advanced' : b.group === 'hired' ? 'hired' : b.ta === 'accepted' ? 'accepted' : 'rejected';
      const v = totals[key];
      if (v !== null && typeof v === 'object') return v;
      return { status: 'ok', raw: { total: v } };
    },
  };
  return { env, queries, routes };
}

describe('the table report card', () => {
  const base = {
    report: 'daily_funnel',
    title: 'T',
    covers: 'Mon (IST day) · All jobs · read now',
    tables: [{ title: 'A', columns: [{ label: 'L', format: 'text', align: 'left' }, { label: 'N', format: 'count', align: 'right' }, { label: 'P', format: 'percent', align: 'right' }], rows: [{ cells: ['x', 0, null] }, { cells: ['y', 5, 100], total: true }] }],
    footnotes: ['note'],
  };
  it('accepts a good card, rebuilds it field by field and keeps zero and null', () => {
    const card = buildTableReportCard({ ...base, extra: 'dropped', tables: [{ ...base.tables[0], extra: 1 }] });
    expect(card).toMatchObject({ type: 'table_report', v: 1, report: 'daily_funnel' });
    expect(card?.tables[0].rows[0].cells).toEqual(['x', 0, null]);
    expect(card?.tables[0].rows[1].total).toBe(true);
    expect(JSON.stringify(card)).not.toContain('extra');
  });
  it.each([
    ['a cell that is not a whole number', { tables: [{ ...base.tables[0], rows: [{ cells: ['x', 1.5, null] }] }] }],
    ['a negative count', { tables: [{ ...base.tables[0], rows: [{ cells: ['x', -1, null] }] }] }],
    ['a text cell that is a number', { tables: [{ ...base.tables[0], rows: [{ cells: [3, 1, null] }] }] }],
    ['the wrong number of cells', { tables: [{ ...base.tables[0], rows: [{ cells: ['x', 1] }] }] }],
    ['an unknown format', { tables: [{ ...base.tables[0], columns: [{ label: 'L', format: 'money', align: 'left' }, ...base.tables[0].columns.slice(1)] }] }],
    ['an at sign', { title: 'a@b' }],
    ['a control character', { covers: 'x\u0007y' }],
    ['no tables', { tables: [] }],
    ['five tables', { tables: Array.from({ length: 5 }, () => base.tables[0]) }],
    ['a bad report key', { report: 'Daily Funnel' }],
    ['too many footnotes', { footnotes: Array.from({ length: 9 }, () => 'n') }],
  ])('refuses %s', (_name, patch) => {
    expect(buildTableReportCard({ ...base, ...patch })).toBeNull();
  });
  it('never throws on rubbish', () => {
    for (const v of [null, undefined, 3, 'x', [], { tables: 'x' }]) expect(buildTableReportCard(v)).toBeNull();
  });
  it('reads as one compact line of figures on a later turn, without the job title', () => {
    const card = buildTableReportCard({ ...base, covers: 'Job: Secret Title · x', model_note: 'one job' });
    const text = tableReportTranscript(card);
    expect(text).toContain('do not retype');
    expect(text).toContain('y 5 (100%)');
    expect(text).toContain('x 0 (-)');
    expect(text).not.toContain('Secret Title');
    expect(isTableReportCard(card)).toBe(true);
    expect(isTableReportCard({ type: 'report' })).toBe(false);
  });
});

describe('the fixed queries', () => {
  const scopes = [{ kind: 'all' }, { kind: 'job', id: JOB }, { kind: 'agent', id: AGENT }] as const;
  it.each(scopes.map((s) => [s.kind, s] as const))('compile and pass the reads layer\'s SQL check (%s)', (_k, scope) => {
    for (const spec of Object.values(dailyFunnelSpecs(DAY, scope))) {
      const compiled = compileHikuQuery(spec);
      expect(compiled.ok).toBe(true);
      if (compiled.ok) expect(checkCompiledSql(compiled.query.sql)).toEqual({ ok: true });
    }
  });
  it('counts distinct candidates, by the IST day, with the person-outcome rule for Connected', () => {
    const sql = (key: 'imported' | 'dialled' | 'connected', scope = scopes[0] as never) => {
      const c = compileHikuQuery(dailyFunnelSpecs(DAY, scope)[key]);
      if (!c.ok) throw new Error(c.reason);
      return c.query.sql;
    };
    expect(sql('imported')).toContain('count(distinct t0.candidate_id)');
    expect(sql('imported')).toContain("t0.imported_on_ist = '2026-12-22'::date");
    expect(sql('imported')).toContain("<> 'r1_public_booking'");
    expect(sql('dialled')).toContain("t0.dialled_on_ist = '2026-12-22'::date");
    expect(sql('dialled')).not.toContain('outcome_class');
    const connected = sql('connected');
    expect(connected).toContain('t0.answered_at is not null');
    for (const o of PERSON_OUTCOMES) expect(connected).toContain(`'${o}'`);
    for (const o of ['voicemail', 'no_answer', 'busy', 'provider_error', 'cancelled', 'window_closed']) expect(connected).not.toContain(`'${o}'`);
    expect(sql('dialled', { kind: 'job', id: JOB } as never)).toContain(`t2.job_mapping_id = '${JOB}'::uuid`);
    expect(sql('imported', { kind: 'agent', id: AGENT } as never)).toContain(`t1.role_id = '${AGENT}'::uuid`);
  });
});

describe('report.daily_funnel', () => {
  it('works every figure out once: shares, the verdict split and the TA lines add up', async () => {
    const { env, queries, routes } = fakeEnv();
    const out = await dailyFunnelReport.run({}, env);
    expect(out.status).toBe('ok');
    if (out.status !== 'ok') return;
    expect(queries).toHaveLength(3);
    expect(out.data).toMatchObject({
      day: DAY, scope: 'all jobs', imported: 61, dialled: 48, dialled_share_of_imported_percent: 79, connected: 31, connected_share_of_dialled_percent: 65,
      scored: 20, scored_share_of_connected_percent: 65,
    });
    expect(out.data.ai_recommendation_of_scored).toMatchObject({ select: 6, borderline: 7, reject: 5, no_verdict: 2, select_share_of_scored_percent: 30 });
    expect(out.data.ta_decision).toMatchObject({ ta_select_of_scored_on_the_day: 9, ta_rejected_of_scored_on_the_day: 4, ta_pending_open_backlog_all_days: 120, ta_select_advanced: 5, ta_select_hired: 3, ta_select_other_stages: 1 });
    expect(out.data.not_available).toBeUndefined();
    const [funnel, verdicts, ta, stages] = out.card.tables;
    expect(funnel.rows.map((r) => r.cells)).toEqual([['Imported', 61, null], ['Dialled', 48, 79], ['Connected', 31, 65], ['Scored', 20, 65]]);
    expect(verdicts.rows.map((r) => r.cells)).toEqual([['Select', 6, 30], ['Borderline', 7, 35], ['Reject', 5, 25], ['No verdict', 2, 10], ['Scored', 20, 100]]);
    expect(ta.rows.map((r) => r.cells[1])).toEqual([9, 4, 120]);
    // The stage lines add up to TA select.
    expect(stages.rows.map((r) => r.cells[1])).toEqual([5, 3, 1, 9]);
    expect(out.card.title).toBe('Daily funnel, Tue 22 Dec 2026');
    expect(out.card.covers).toContain('All jobs');
    expect(out.card.covers).toContain('read 22 Dec 2026, 18:40 IST');
    expect(out.card.footnotes.join(' ')).toContain('HIKU keeps the current Ashby state');
    // One scored read, six list totals, no per-person read.
    expect(routes.map((r) => r.template).sort()).toEqual([
      '/api/candidates/page', '/api/candidates/page', '/api/candidates/page', '/api/candidates/page', '/api/candidates/page', '/api/candidates/scored',
    ]);
    const bodies = routes.filter((r) => r.template === '/api/candidates/page').map((r) => r.args?.body as Record<string, string>);
    expect(bodies.filter((b) => b.scored_from === DAY && b.scored_to === DAY)).toHaveLength(4);
    expect(bodies.find((b) => b.ta === 'pending')).not.toHaveProperty('scored_from');
  });

  it('has no "No verdict" line when the three add up to Scored, and a dash for a share with no base', async () => {
    const { env } = fakeEnv({ db: { imported: count(0), dialled: count(0), connected: count(0) }, scored: { status: 'ok', raw: { counts: { total: 0, advance: 0, hold: 0, reject: 0, none: 0, withheld: 0 } } } });
    const out = await dailyFunnelReport.run({}, env);
    if (out.status !== 'ok') throw new Error('not ok');
    const [funnel, verdicts] = out.card.tables;
    expect(funnel.rows.map((r) => r.cells)).toEqual([['Imported', 0, null], ['Dialled', 0, null], ['Connected', 0, null], ['Scored', 0, null]]);
    expect(verdicts.rows.map((r) => r.cells[0])).toEqual(['Select', 'Borderline', 'Reject', 'Scored']);
    expect(out.data.dialled_share_of_imported_percent).toBeNull();
    expect(sharePercent(1, 0)).toBeNull();
    expect(sharePercent(null, 5)).toBeNull();
    expect(sharePercent(1, 3)).toBe(33);
  });

  it('says a figure is not available when it cannot be read, and never estimates it', async () => {
    const { env } = fakeEnv({
      db: { connected: { ok: false, code: 'db_timeout' } },
      scored: { status: 'failed', code: 'service_unavailable' },
      totals: { pending: { status: 'failed', code: 'not_found' }, advanced: null },
    });
    const out = await dailyFunnelReport.run({}, env);
    if (out.status !== 'ok') throw new Error('not ok');
    expect(out.data.connected).toBeNull();
    expect(out.data.scored).toBeNull();
    expect(out.data.scored_share_of_connected_percent).toBeNull();
    expect(out.data.not_available).toEqual(expect.arrayContaining(['connected', 'scored', 'ai_recommendation', 'ta_pending', 'ta_select_by_stage']));
    expect(out.card.tables).toHaveLength(3);
    const funnel = out.card.tables[0].rows.map((r) => r.cells);
    expect(funnel[2]).toEqual(['Connected', null, null]);
    expect(out.card.footnotes.join(' ')).toContain('n/a');
  });

  it('refuses a verdict split that does not add up to the scored total', async () => {
    const { env } = fakeEnv({ scored: { status: 'ok', raw: { counts: { total: 20, advance: 6, hold: 7, reject: 5, none: 0, withheld: 0 } } } });
    const out = await dailyFunnelReport.run({}, env);
    if (out.status !== 'ok') throw new Error('not ok');
    expect(out.data.scored).toBeNull();
    expect((out.data.ai_recommendation_of_scored as Record<string, unknown>).select).toBeNull();
  });

  it('fails when nothing at all can be read, and stops the turn on a rate limit', async () => {
    const down = fakeEnv({
      db: { imported: { ok: false, code: 'db_unavailable' }, dialled: { ok: false, code: 'db_unavailable' }, connected: { ok: false, code: 'db_unavailable' } },
      scored: { status: 'failed', code: 'service_unavailable' },
      totals: { accepted: { status: 'failed', code: 'x' }, rejected: { status: 'failed', code: 'x' }, pending: { status: 'failed', code: 'x' }, advanced: { status: 'failed', code: 'x' }, hired: { status: 'failed', code: 'x' } },
    });
    expect(await dailyFunnelReport.run({}, down.env)).toEqual({ status: 'failed', code: 'report_unavailable' });
    const limited = fakeEnv({ scored: { status: 'rate_limited', retryAfterS: 5 } });
    const out = await dailyFunnelReport.run({}, limited.env);
    expect(out).toEqual({ status: 'stop', result: { status: 'rate_limited', retryAfterS: 5 } });
  });

  it('refuses a day after today and defaults to today in India', async () => {
    expect(await dailyFunnelReport.run({ day: '2026-12-23' }, fakeEnv().env)).toMatchObject({ status: 'failed', code: 'day_after_today' });
    const out = await dailyFunnelReport.run({ day: '2026-12-21' }, fakeEnv().env);
    if (out.status !== 'ok') throw new Error('not ok');
    expect(out.data.day).toBe('2026-12-21');
  });

  it('scopes to a job found by name, to a job by id and to an agent; the title goes only in an untrusted block', async () => {
    const byName = fakeEnv();
    const out = await dailyFunnelReport.run({ job_name: 'Sales Program Advisor US' }, byName.env);
    if (out.status !== 'ok') throw new Error('not ok');
    expect(out.data.scope).toBe('one job');
    expect(JSON.stringify(out.data)).not.toContain('Sales Program');
    expect(out.untrusted).toEqual([{ source: 'ashby_job_title', text: 'Sales Program Advisor US' }]);
    expect(out.card.covers).toContain('Job: Sales Program Advisor US');
    expect(out.card.model_note).not.toContain('Sales Program');
    expect(JSON.stringify(byName.queries[1])).toContain(JOB);
    const scoredCall = byName.routes.find((r) => r.template === '/api/candidates/scored');
    expect(scoredCall?.args?.query).toMatchObject({ job_id: JOB, from: DAY, to: DAY });
    expect(byName.routes.filter((r) => r.template === '/api/candidates/page').every((r) => (r.args?.body as Record<string, string>).job === JOB)).toBe(true);

    const byAgent = fakeEnv();
    const a = await dailyFunnelReport.run({ agent_id: AGENT }, byAgent.env);
    if (a.status !== 'ok') throw new Error('not ok');
    expect(a.data.scope).toBe('one agent');
    expect(byAgent.routes.find((r) => r.template === '/api/candidates/scored')?.args?.query).toMatchObject({ role_id: AGENT });

    expect(await dailyFunnelReport.run({ job_id: 'ffffffff-6666-4666-8666-0000000000ff' }, fakeEnv().env)).toEqual({ status: 'failed', code: 'not_found' });
    expect(await dailyFunnelReport.run({ agent_id: AGENT }, fakeEnv({ role: { status: 'failed', code: 'not_found' } }).env)).toEqual({ status: 'failed', code: 'not_found' });
  });

  it('offers the matches instead of a card when a job name fits none or several jobs, and runs nothing', async () => {
    const e = fakeEnv();
    const out = await dailyFunnelReport.run({ job_name: 'Program Advisor' }, e.env);
    expect(out.status).toBe('unresolved');
    expect(e.queries).toHaveLength(0);
    const none = await dailyFunnelReport.run({ job_name: 'Quantum Plumber' }, fakeEnv().env);
    expect(none.status).toBe('unresolved');
  });

  it('takes at most one of job_id, job_name and agent_id, and nothing else', () => {
    expect(dailyFunnelReport.input.safeParse({ job_id: JOB, agent_id: AGENT }).success).toBe(false);
    expect(dailyFunnelReport.input.safeParse({ day: '2026-02-30' }).success).toBe(false);
    expect(dailyFunnelReport.input.safeParse({ from: DAY }).success).toBe(false);
    expect(dailyFunnelReport.input.safeParse({ day: DAY, job_name: 'Sales' }).success).toBe(true);
  });

  it('keeps every figure of the card in the data and the footnotes defined once', () => {
    const f = { imported: 10, dialled: 8, connected: 4, scored: 3, select: 1, borderline: 1, reject: 1, noVerdict: 0, taSelect: 1, taRejected: 0, taPending: 7, stageAdvanced: 1, stageHired: 0 };
    const { card, data } = buildDailyFunnel({ day: DAY, scopeKind: 'all', scopeLine: 'All jobs', readAt: 'x', f });
    expect(card).not.toBeNull();
    const texts = JSON.stringify(card);
    for (const n of [10, 8, 4, 3, 7]) expect(texts).toContain(`${n}`);
    expect(data).toMatchObject({ imported: 10, ta_decision: { ta_pending_open_backlog_all_days: 7, ta_select_hired: 0 } });
    expect(card!.footnotes.filter((n) => n.startsWith('Imported:'))).toHaveLength(1);
  });
});

describe('the tool', () => {
  const deps = (over: Record<string, unknown> = {}) => {
    const posted: Array<{ card: Record<string, unknown>; body: string }> = [];
    const e = fakeEnv();
    const calls = { query: 0 };
    return {
      posted,
      calls,
      deps: {
        routes: { call: async (_m: string, template: string, _p: Record<string, string>, body: unknown, _c: unknown, query?: Record<string, string>) => e.env.route({ method: 'GET', template, params: {} }, { body, query }) },
        clock: () => NOW,
        turnMemo: (() => { const m = new Map<string, unknown>(); return () => m; })(),
        postCard: async (_c: HikuToolContext, card: Record<string, unknown>, body: string) => { posted.push({ card, body }); },
        db: () => ({ query: async (spec: unknown) => { calls.query += 1; const a = await e.env.query(spec as never); return a.ok ? { ok: true as const, columns: [], rows: a.rows, row_count: 1, more: false, cut: false } : { ok: false as const, code: a.code }; } }),
        dbReadsOn: () => true,
        sleep: async () => undefined,
        ...over,
      } as Parameters<typeof createReadyReportTools>[0],
    };
  };
  const tool = (d: Parameters<typeof createReadyReportTools>[0]) => createReadyReportTools(d)[0];

  it('is one tool per report, admin only through the registry, on the reports switch, a strict read', () => {
    const t = createReadyReportTools(deps().deps);
    expect(t.map((x) => x.name)).toEqual(HIKU_READY_REPORTS.map((r) => r.tool));
    expect(t[0]).toMatchObject({ name: 'report.daily_funnel', class: 'read', capability: 'reports', roles: ['admin'] });
    expect(t[0].description).not.toMatch(/admin/i);
    expect(t[0].description.includes('@')).toBe(false);
  });

  it('posts the app-drawn card and returns the figures with how to reply', async () => {
    const d = deps();
    const result = await tool(d.deps).handler({}, ctx());
    expect(result.status).toBe('ok');
    expect(d.posted).toHaveLength(1);
    expect(d.posted[0].card).toMatchObject({ type: 'table_report', report: 'daily_funnel' });
    const shaped = tool(d.deps).shaper((result as { raw: unknown }).raw, {});
    expect(shaped.data).toMatchObject({ imported: 61, card_posted: true });
    expect(String(shaped.data.how_to_reply)).toContain('do not retype');
    expect(shaped.summary).toMatchObject({ dialled_share_of_imported_percent: 79 });
  });

  it('tells the model to draw the table itself when the card could not be posted', async () => {
    const d = deps({ postCard: async () => { throw new Error('hiku_turn_not_running'); } });
    const result = await tool(d.deps).handler({}, ctx());
    const shaped = tool(d.deps).shaper((result as { raw: unknown }).raw, {});
    expect(shaped.data.card_posted).toBe(false);
    expect(String(shaped.data.how_to_reply)).toContain('could NOT be drawn');
  });

  it('follows the database reads switch, caps calls per reply and per day', async () => {
    expect(await tool(deps({ dbReadsOn: () => false }).deps).handler({}, ctx())).toEqual({ status: 'failed', code: 'switched_off' });
    const d = deps();
    const t = tool(d.deps);
    for (let i = 0; i < READY_REPORTS_PER_TURN; i += 1) expect((await t.handler({}, ctx())).status).toBe('ok');
    expect(await t.handler({}, ctx())).toEqual({ status: 'failed', code: 'turn_report_limit' });
    expect(await tool(deps({ countCallsSince: async () => 10_000 }).deps).handler({}, ctx())).toEqual({ status: 'failed', code: 'daily_budget' });
    expect(await tool(deps({ countCallsSince: async () => { throw new Error('x'); } }).deps).handler({}, ctx())).toEqual({ status: 'failed', code: 'budget_unreadable' });
  });

  it('waits for a busy reader (one query at a time) and then gives up with a stable code', async () => {
    let busy = 2;
    const sleeps: number[] = [];
    const d = deps({
      db: () => ({ query: async () => (busy-- > 0 ? { ok: false as const, code: 'db_busy' } : { ok: true as const, columns: [], rows: [{ count_distinct_candidate_id: 5 }], row_count: 1, more: false, cut: false }) }),
      sleep: async (ms: number) => { sleeps.push(ms); },
    });
    const result = await tool(d.deps).handler({}, ctx());
    expect(result.status).toBe('ok');
    expect(sleeps.length).toBe(2);
    const stuck = deps({ db: () => ({ query: async () => ({ ok: false as const, code: 'db_busy' }) }), sleep: async () => undefined });
    const out = await tool(stuck.deps).handler({}, ctx());
    // The three database figures are unavailable; the rest of the report still stands.
    const shaped = tool(stuck.deps).shaper((out as { raw: unknown }).raw, {});
    expect(shaped.data.imported).toBeNull();
    expect(shaped.data.scored).toBe(20);
    expect(READY_QUERY_TRIES).toBeGreaterThan(2);
    const noDb = await tool(deps({ db: () => null }).deps).handler({}, ctx());
    expect((tool(deps().deps).shaper((noDb as { raw: unknown }).raw, {})).data.dialled).toBeNull();
  });

  it('answers a name that fits several jobs with the matches and no card', async () => {
    const d = deps();
    const result = await tool(d.deps).handler({ job_name: 'Program Advisor' }, ctx());
    const shaped = tool(d.deps).shaper((result as { raw: unknown }).raw, {});
    expect(d.posted).toHaveLength(0);
    expect(shaped.data.job_resolved).toBe(false);
    expect(shaped.data).not.toHaveProperty('how_to_reply');
    expect(() => shapeReadyReport(null)).toThrow();
  });

  it('is in the one tool set, with the same catalogue for everyone, and the prompt names it', () => {
    const never = async (): Promise<never> => { throw new Error('unused'); };
    const set = createHikuToolSet({
      routes: { call: async () => ({ status: 'failed' as const, code: 'unused' }) }, turnMemo: () => null, clock: () => NOW, status: never,
      setup: { attachments: { getAttachment: never }, linkRole: never, notify: never, candidateQuestions: never, mappingStatuses: never },
      reports: { store: { insertReport: never, getReport: never, countReportsSince: never }, postCard: never },
      mine: { unresolvedActions: never, agentGaps: never, overdueCallbacks: never, areasOff: () => undefined, latestUserText: never, postCard: never },
      pipeline: { facts: never },
    } as never);
    expect(set.map((x) => x.name)).toContain('report.daily_funnel');
    const prompt = buildSystemPrompt(loadSystemPromptText(), new HikuToolRegistry(set));
    expect(prompt.text).toContain('report.daily_funnel');
  });
});

describe('the numbers guard', () => {
  it('lets the report\'s figures and shares through (percent keys declared) and still stops an invented number', async () => {
    const { env } = fakeEnv();
    const out = await dailyFunnelReport.run({}, env);
    if (out.status !== 'ok') throw new Error('not ok');
    const allowed = new HikuAllowedNumbers();
    allowed.addJson(out.data);
    const good = checkGrounding('61 imported and 48 dialled (79%), 31 connected (65%); 20 scored, 6 of them Select (30%). 120 are waiting on the talent team.', allowed);
    expect(good.ok).toBe(true);
    const bad = checkGrounding('We dialled 52 people (85%).', allowed);
    expect(bad.ok).toBe(false);
  });
});

vi.setConfig({ testTimeout: 20_000 });
