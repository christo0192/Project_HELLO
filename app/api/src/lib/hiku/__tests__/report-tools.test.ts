/**
 * The report tools of slice S7 (design 2.7 and 6). The design's done-when: the card's numbers equal
 * the source routes' numbers in a fixture test; the numbers guard blocks a planted number that is not
 * in the report and lets the report's numbers through, including a percentage the calculator derived
 * from two of them; grounding sources exclude dates and ids (R48). Also: the capability switch, roles,
 * ownership through owner-scoped routes (another owner's agent or job), date validation (400-day,
 * reversed, future, span caps), the route's 400 / 403 / 404 / 429 / 500, a report never partial, the
 * export check (only a report of this chat and this user), CSV formula escaping, a print view that is
 * plain data, and the R51 timing budget.
 */

import { describe, expect, it, vi } from 'vitest';
import { checkGrounding, HikuAllowedNumbers } from '../guards/grounding.js';
import { MemoryHikuStore } from '../memory-store.js';
import { buildSystemPrompt, loadSystemPromptText } from '../render.js';
import { MemoryHikuReportStore } from '../report-store.js';
import { HIKU_REPORT_ROW_LABELS } from '../report-messages.js';
import {
  buildReportCard,
  buildReportCsv,
  buildReportPrint,
  funnelRows,
  impactRows,
  type HikuStoredReport,
} from '../reports.js';
import { calcComputeTool } from '../tools/calc.js';
import { HikuToolRegistry } from '../tools/registry.js';
import { createReportTools, HIKU_REPORT_ROUTES, shapeReport } from '../tools/report-tools.js';
import { AT, CAPS, CONV, execute, expectNoPii, fakeRoutes, JOB, OTHER_USER, PII, ROLE, timeIt, USER } from './s7-helpers.js';

// 2026-12-14 12:00 IST.
const NOW = Date.parse('2026-12-14T06:30:00.000Z');
const NAMES = ['report.agent_performance', 'report.export', 'report.funnel', 'report.job_week', 'report.stakeholder_summary'];

const funnelAnswer = {
  range: { from: '2026-12-01', to: '2026-12-07' },
  totals: {
    entered_parse: 200, parsed_ok: 180, dialed: 120, connected: 73, consent_passed: 70, answered_ge1: 66, scored: 61, qualified: 22, on_hold: 25,
    disqualified: 14, human_review: 3, attempts_total: 300, connects_total: 90, hr_qualified: 4, hr_disqualified: 1, hr_awaiting: 9, hr_unknown: 0, candidates_total: 210, total_call_seconds: 98765,
  },
  conversions: { dial_to_connect: 73 / 120, scored_to_qualified: 22 / 61, hr_advance_rate: 0.8 },
  series: [{ cohort_day: '2026-12-01', dialed: 5, median_ttfc_sec: 444, note: PII.name }],
  refreshed_at: '2026-12-07T10:00:00+00:00',
  meta: { hr_tracking_configured: true, schema_current: true, rollup_refreshed_at: null, rollup_freshness_known: true, refresh_window_days: 35 },
  filters: { role_id: null, job_id: null },
};

const STEPS = ['came_in', 'called', 'connected', 'scored', 'decided', 'moved_forward', 'r1', 'r2', 'offer', 'hired'];
const REACHED = [150, 140, 90, 61, 55, 30, 12, 5, 2, 1];
const impactAnswer = {
  ok: true,
  meta: { generatedAt: '2026-12-14T06:00:00.000Z', timezone: 'Asia/Kolkata', progressEnabled: true, lastPassAt: '2026-12-14T05:00:00.000Z', coverage: { checked: 140, total: 150 }, staleRows: 0, labelsConfigured: true, unlabelledStages: 0, minTimingN: 5 },
  filters: { from: '2026-12-01', to: '2026-12-07', job: null, jobs: [{ id: JOB, label: PII.label }] },
  pipeline: STEPS.map((step, i) => ({ step, label: `Label ${step}`, reached: REACHED[i], ofPrevious: 0.9, ofCameIn: 0.5, stillHere: 3, droppedHere: 1 })),
  verdictOutcomes: { columns: [], rows: [
    { verdict: 'select', label: 'Select', total: 22, cells: {} }, { verdict: 'borderline', label: 'B', total: 25, cells: {} },
    { verdict: 'reject', label: 'R', total: 14, cells: {} }, { verdict: 'held', label: 'H', total: 2, cells: {} }, { verdict: 'none', label: 'N', total: 4, cells: {} },
  ] },
  leaves: [{ stageId: 's', stageTitle: PII.label, milestone: null, archived: 3, byReasonType: {}, topReasons: [{ text: PII.reason, count: 3 }] }],
  timings: [], cohorts: [], byJob: [{ jobId: JOB, label: PII.label, cameIn: 150, shares: {} }],
};
const assessedAnswer = { assessed_count: 61, average_score: 2.9, recommendation_distribution: { advance: 20, hold: 25, reject: 16 } };
const jobsAnswer = { jobs: [{ id: JOB, name: PII.label, status: 'enabled', role_id: ROLE }] };
const roleAnswer = { id: ROLE, title: PII.label, jd: PII.resume, owner_id: USER };

function world(opts: { clock?: () => number; postCard?: ReturnType<typeof vi.fn> } = {}) {
  const mem = new MemoryHikuStore(() => NOW);
  const reports = new MemoryHikuReportStore(mem);
  const routes = fakeRoutes(Object.values(HIKU_REPORT_ROUTES));
  routes.answers.set('/api/funnel/summary', { status: 200, body: funnelAnswer });
  routes.answers.set('/api/impact/summary', { status: 200, body: impactAnswer });
  routes.answers.set('/api/candidates/summary', { status: 200, body: assessedAnswer });
  routes.answers.set('/api/candidates/ashby-jobs', { status: 200, body: jobsAnswer });
  routes.answers.set(`/api/roles/${ROLE}`, { status: 200, body: roleAnswer });
  const postCard = opts.postCard ?? vi.fn(async () => undefined);
  const list = createReportTools({ routes: routes.client, reports, postCard: postCard as never, clock: opts.clock ?? (() => NOW) });
  return { mem, reports, routes, postCard, list, registry: new HikuToolRegistry(list) };
}

const WEEK = { from: '2026-12-01', to: '2026-12-07' };

describe('the report catalogue', () => {
  it('is the five report tools, read on the reports switch, strict, fixed labels, no at sign', () => {
    const { list, registry } = world();
    expect(list.map((t) => t.name).sort()).toEqual(NAMES);
    for (const t of list) {
      expect(t.class).toBe('read');
      expect(t.capability).toBe('reports');
      expect(t.labelFor).toBeUndefined();
      expect(`${t.name}${t.description}${t.label}`).not.toContain(AT);
    }
    const prompt = buildSystemPrompt(loadSystemPromptText(), registry).text;
    expect(prompt).not.toContain(AT);
    expect(prompt).toBe(buildSystemPrompt(loadSystemPromptText(), world().registry).text);
  });

  it('switched off: absent for the model and refused before any request', async () => {
    const w = world();
    const off = { ...CAPS, reports: false };
    expect(w.registry.enabledFor({ role: 'admin', capabilities: off })).toEqual([]);
    for (const tool of NAMES) {
      const { outcome } = await execute(w.registry, tool, { ...WEEK, role_id: ROLE }, { capabilities: off });
      expect(outcome).toMatchObject({ kind: 'refused', code: 'switched_off' });
    }
    expect(w.routes.seen).toEqual([]);
  });

  it('roles: interviewer and admin; a viewer is refused', async () => {
    const w = world();
    expect(w.registry.enabledFor({ role: 'interviewer', capabilities: CAPS }).sort()).toEqual(NAMES);
    expect(w.registry.enabledFor({ role: 'viewer', capabilities: CAPS })).toEqual([]);
    const { outcome } = await execute(w.registry, 'report.funnel', WEEK, { role: 'viewer' });
    expect(outcome).toMatchObject({ kind: 'refused', code: 'role_not_allowed' });
    const ok = await execute(w.registry, 'report.funnel', WEEK, { role: 'interviewer' });
    expect(ok.outcome.kind).toBe('ok');
  });
});

describe('the stored report and its card equal the source routes (design S7 done-when)', () => {
  it('stakeholder summary: every card value is the source number; the model gets the stored figures only', async () => {
    const w = world();
    const { outcome, recorder } = await execute(w.registry, 'report.stakeholder_summary', WEEK, { role: 'interviewer' });
    expect(outcome.kind).toBe('ok');
    expect(w.routes.seen).toEqual(['/api/impact/summary?from=2026-12-01&to=2026-12-07', '/api/funnel/summary?from=2026-12-01&to=2026-12-07', '/api/candidates/summary']);
    const [stored] = [...w.reports.rows.values()];
    expect(stored).toMatchObject({ ownerId: USER, conversationId: CONV, kind: 'stakeholder_summary', params: { from: '2026-12-01', to: '2026-12-07', job_id: null } });
    expect(stored.sources).toEqual([
      { source: 'impact', path: '/api/impact/summary' }, { source: 'funnel', path: '/api/funnel/summary' }, { source: 'candidates', path: '/api/candidates/summary' },
    ]);

    // The card is the stored row's, posted once, with the fixed title.
    expect(w.postCard).toHaveBeenCalledTimes(1);
    const [, card, body] = w.postCard.mock.calls[0] as [unknown, Record<string, unknown>, string];
    expect(card).toEqual(buildReportCard(stored));
    expect(card.title).toBe('Stakeholder summary, 2026-12-01 to 2026-12-07');
    expect(body).toBe('Stakeholder summary, 2026-12-01 to 2026-12-07');
    expect(card.exports).toEqual(['csv', 'print']);
    const byLabel = new Map((card.rows as Array<{ label: string; value: unknown }>).map((r) => [r.label, r.value]));
    const L = HIKU_REPORT_ROW_LABELS;
    for (const k of ['dialed', 'connected', 'scored', 'qualified', 'on_hold', 'disqualified', 'attempts_total'] as const) {
      expect(byLabel.get(L[`funnel.${k}`]), k).toBe(funnelAnswer.totals[k]);
    }
    STEPS.forEach((s, i) => expect(byLabel.get(L[`impact.${s}`]), s).toBe(REACHED[i]));
    expect(byLabel.get(L['impact.verdict_select'])).toBe(22);
    expect(byLabel.get(L['assessed.average_score'])).toBe(2.9);
    expect(byLabel.get(L['funnel.dial_to_connect'])).toBe('60.8% (73 of 120)');
    const dial = stored.data.rows.find((r) => r.key === 'funnel.dial_to_connect')!;
    expect(dial).toEqual({ key: 'funnel.dial_to_connect', kind: 'ratio', value: funnelAnswer.conversions.dial_to_connect, numerator: 73, denominator: 120 });

    // What the model sees and what the call record keeps: the stored figures, no personal data.
    expect(outcome.kind === 'ok' && outcome.result.data).toMatchObject({ report_id: stored.id, kind: 'stakeholder_summary', from: '2026-12-01', to: '2026-12-07', card_posted: true });
    expectNoPii([outcome, recorder.rows, stored, card]);
    expect(JSON.stringify(stored)).not.toContain('98765');
  });

  it('job report for one job: checks the job is visible first, filters both sources by it', async () => {
    const w = world();
    const { outcome } = await execute(w.registry, 'report.job_week', { ...WEEK, job_id: JOB }, { role: 'interviewer' });
    expect(outcome.kind).toBe('ok');
    expect(w.routes.seen).toEqual([
      '/api/candidates/ashby-jobs',
      `/api/impact/summary?from=2026-12-01&job=${JOB}&to=2026-12-07`,
      `/api/funnel/summary?from=2026-12-01&job_id=${JOB}&to=2026-12-07`,
    ]);
    expect([...w.reports.rows.values()][0].data.scope).toEqual({ job_id: JOB, role_id: null });
  });

  it('agent report: the owner-scoped agent read first, then the funnel by role', async () => {
    const w = world();
    const { outcome } = await execute(w.registry, 'report.agent_performance', { ...WEEK, role_id: ROLE }, { role: 'interviewer' });
    expect(outcome.kind).toBe('ok');
    expect(w.routes.seen).toEqual([`/api/roles/${ROLE}`, `/api/funnel/summary?from=2026-12-01&role_id=${ROLE}&to=2026-12-07`]);
    const stored = [...w.reports.rows.values()][0];
    expect(stored.data.rows.find((r) => r.key === 'funnel.dialed')?.value).toBe(120);
    expectNoPii(stored);
  });
});

describe('the numbers guard and the report (design 6.3; R48)', () => {
  async function grounded() {
    const w = world();
    const { outcome, recorder } = await execute(w.registry, 'report.funnel', WEEK);
    const allowed = new HikuAllowedNumbers();
    // What the engine assembles: the chat's stored reports and the calls' stored result summaries.
    const sources = await w.mem.listGroundingSources(CONV, '2000-01-01T00:00:00.000Z', 100);
    for (const report of sources.reports) allowed.addJson(report);
    for (const row of recorder.rows) if (row.resultSummary) allowed.addJson(row.resultSummary);
    return { w, outcome, allowed };
  }

  it("lets the report's numbers through and blocks a planted one", async () => {
    const { allowed } = await grounded();
    expect(checkGrounding('We dialled 120 candidates and reached 73, a 61% connect rate; 22 got Select.', allowed).ok).toBe(true);
    expect(checkGrounding('That is 60.8% of those dialled, from 300 attempts.', allowed).ok).toBe(true);
    const planted = checkGrounding('We dialled 120 and reached 95.', allowed);
    expect(planted.ok).toBe(false);
    expect(planted.unsupported.map((n) => n.raw)).toEqual(['95']);
  });

  it('lets through a percentage the calculator derived from two report figures, and refuses an invented operand', async () => {
    const { allowed } = await grounded();
    // Before the calculator runs, the derived figure is not allowed.
    expect(checkGrounding('Reached is 13.64% above Select-to-scored.', allowed).ok).toBe(false);
    const ctx = { userId: USER, role: 'admin' as const, conversationId: CONV, turnId: 't', step: 1, idx: 0, callId: 'c', signal: new AbortController().signal, grounding: allowed };
    const ok = await calcComputeTool.handler({ op: 'percent_change', operands: [22, 25], decimals: 2 }, ctx);
    expect(ok).toMatchObject({ status: 'ok', raw: { result: 13.64 } });
    // The engine adds every successful tool result to the allowed set (rule 1 / 4).
    allowed.addJson(calcComputeTool.shaper((ok as { raw: unknown }).raw, { op: 'percent_change', operands: [22, 25], decimals: 2 }).data);
    expect(checkGrounding('Borderline is 13.64% above Select.', allowed).ok).toBe(true);
    const ratio = await calcComputeTool.handler({ op: 'ratio', operands: [73, 120], decimals: 2 }, ctx);
    expect(ratio).toMatchObject({ status: 'ok', raw: { result: 0.61 } });
    expect(await calcComputeTool.handler({ op: 'ratio', operands: [95, 120], decimals: 2 }, ctx)).toEqual({ status: 'failed', code: 'operand_not_grounded' });
  });

  it('never harvests dates, ids or times from a stored report (R48)', async () => {
    const { allowed } = await grounded();
    // 2026 / 12 / 01 / 07 from the range, the report id's digits, the as-of time's 10.
    for (const planted of ['We had 2026 calls.', 'Exactly 12 of them were urgent and 13 more.', 'It took 17 minutes.']) {
      expect(checkGrounding(planted, allowed).ok, planted).toBe(false);
    }
  });
});

describe('dates, ownership and failures', () => {
  it('refuses a 400-day range, a reversed range, a future day and spans over the caps', () => {
    const { registry } = world();
    const access = { role: 'admin' as const, capabilities: CAPS };
    const refused: Array<[string, Record<string, unknown>]> = [
      ['report.funnel', { from: '2025-11-10', to: '2026-12-14' }],
      ['report.funnel', { from: '2026-12-07', to: '2026-12-01' }],
      ['report.funnel', { from: '2026-12-10', to: '2026-12-15' }],
      ['report.funnel', { from: '2026-09-01', to: '2026-12-02' }],
      ['report.job_week', { from: '2026-11-01', to: '2026-12-02' }],
      ['report.agent_performance', { role_id: ROLE, from: '2026-11-01', to: '2026-12-02' }],
      ['report.stakeholder_summary', { from: '2026-02-30', to: '2026-03-02' }],
      ['report.job_week', { ...WEEK, job_id: 'job_A' }],
      ['report.agent_performance', { ...WEEK, role_id: '../../admin' }],
      ['report.funnel', { ...WEEK, path: '/api/admin' }],
    ];
    for (const [tool, args] of refused) expect(registry.check({ tool, args }, access), `${tool} ${JSON.stringify(args)}`).toMatchObject({ ok: false, code: 'invalid_args' });
    expect(registry.check({ tool: 'report.funnel', args: { from: '2026-09-14', to: '2026-12-14' } }, access)).toMatchObject({ ok: true });
    expect(registry.check({ tool: 'report.job_week', args: { from: '2026-11-14', to: '2026-12-14' } }, access)).toMatchObject({ ok: true });
  });

  it("another owner's agent: the agent read's 404, no funnel read, nothing stored", async () => {
    const w = world();
    w.routes.answers.delete(`/api/roles/${ROLE}`);
    const { outcome } = await execute(w.registry, 'report.agent_performance', { ...WEEK, role_id: ROLE }, { role: 'interviewer' });
    expect(outcome).toMatchObject({ kind: 'failed', code: 'not_found', httpStatus: 404 });
    expect(w.routes.seen).toEqual([`/api/roles/${ROLE}`]);
    expect(w.reports.rows.size).toBe(0);
    expect(w.postCard).not.toHaveBeenCalled();
  });

  it("a job the user may not see: not_found before any summary read", async () => {
    const w = world();
    w.routes.answers.set('/api/candidates/ashby-jobs', { status: 200, body: { jobs: [] } });
    const { outcome } = await execute(w.registry, 'report.stakeholder_summary', { ...WEEK, job_id: JOB }, { role: 'interviewer' });
    expect(outcome).toMatchObject({ kind: 'failed', code: 'not_found' });
    expect(w.routes.seen).toEqual(['/api/candidates/ashby-jobs']);
    expect(w.reports.rows.size).toBe(0);
  });

  it('maps the source route 400, 403, 404, 429 and 500; never a partial report', async () => {
    const cases: Array<[number, Record<string, unknown>]> = [
      [400, { kind: 'failed', code: 'bad_request', httpStatus: 400 }],
      [403, { kind: 'failed', code: 'forbidden', httpStatus: 403 }],
      [404, { kind: 'failed', code: 'not_found', httpStatus: 404 }],
      [429, { kind: 'rate_limited', retryAfterS: 7 }],
      [500, { kind: 'failed', code: 'route_error', httpStatus: 500 }],
    ];
    for (const [status, expected] of cases) {
      const w = world();
      w.routes.answers.set('/api/funnel/summary', { status, body: {} });
      const { outcome } = await execute(w.registry, 'report.stakeholder_summary', WEEK);
      expect(outcome, String(status)).toMatchObject(expected);
      expect(w.reports.rows.size).toBe(0);
      expect(w.postCard).not.toHaveBeenCalled();
    }
  });

  it('a source answer of the wrong shape fails as bad_source; a store failure as report_not_stored; a card failure keeps the report', async () => {
    const bad = world();
    bad.routes.answers.set('/api/impact/summary', { status: 200, body: { ok: true, pipeline: 'x' } });
    expect((await execute(bad.registry, 'report.job_week', WEEK)).outcome).toMatchObject({ kind: 'failed', code: 'bad_source' });
    expect(bad.reports.rows.size).toBe(0);

    const down = world();
    down.reports.failOn.add('report_insert');
    expect((await execute(down.registry, 'report.funnel', WEEK)).outcome).toMatchObject({ kind: 'failed', code: 'report_not_stored' });
    expect(down.postCard).not.toHaveBeenCalled();

    const noCard = world({ postCard: vi.fn(async () => { throw new Error('append failed'); }) });
    const r = await execute(noCard.registry, 'report.funnel', WEEK);
    expect(r.outcome.kind === 'ok' && r.outcome.result.data.card_posted).toBe(false);
    expect(noCard.reports.rows.size).toBe(1);
  });
});

describe('report.export (the model checks; the web downloads)', () => {
  it('only a report of this chat owned by this user; another chat, another owner or an id never shown is not_found', async () => {
    const w = world();
    await execute(w.registry, 'report.funnel', WEEK);
    const mine = [...w.reports.rows.values()][0];
    const ok = await execute(w.registry, 'report.export', { report_id: mine.id, format: 'csv' });
    expect(ok.outcome).toMatchObject({ kind: 'ok', result: { data: { report_id: mine.id, kind: 'funnel', format: 'csv', ready: true } } });

    const otherChat = await w.reports.insertReport({ ownerId: USER, conversationId: '99999999-9999-4999-8999-999999999999', kind: 'funnel', params: WEEK, data: mine.data, sources: [] });
    const otherOwner = await w.reports.insertReport({ ownerId: OTHER_USER, conversationId: CONV, kind: 'funnel', params: WEEK, data: mine.data, sources: [] });
    for (const id of [otherChat.id, otherOwner.id, '12345678-1234-4234-8234-123456789012']) {
      const r = await execute(w.registry, 'report.export', { report_id: id, format: 'print' });
      expect(r.outcome, id).toMatchObject({ kind: 'failed', code: 'not_found' });
    }
    // Even an admin cannot export another person's report through the chat.
    const admin = await execute(w.registry, 'report.export', { report_id: otherOwner.id, format: 'csv' }, { role: 'admin' });
    expect(admin.outcome).toMatchObject({ kind: 'failed', code: 'not_found' });
  });
});

function storedFixture(over: Partial<HikuStoredReport['data']> = {}): HikuStoredReport {
  return {
    id: '12345678-1234-4234-8234-123456789012', conversationId: CONV, ownerId: USER, kind: 'funnel', params: WEEK, sources: [], generatedAt: '2026-12-14T04:00:00.000Z',
    data: { kind: 'funnel', range: { ...WEEK }, scope: { job_id: null, role_id: null }, as_of: {}, rows: funnelRows(funnelAnswer).rows, ...over },
  };
}

describe('CSV and print view', () => {
  it('CSV: fixed header, one line per figure, every cell formula-neutralised, BOM and CRLF', () => {
    const csv = buildReportCsv(storedFixture());
    expect(csv.startsWith('﻿report,from,to,figure,value,numerator,denominator\r\n')).toBe(true);
    expect(csv).toContain('Screening funnel, 2026-12-01 to 2026-12-07');
    expect(csv).toContain(`"Screening funnel, 2026-12-01 to 2026-12-07",2026-12-01,2026-12-07,Candidates dialled,120,,\r\n`);
    expect(csv).toContain(`,"Reached, of dialled",${73 / 120},73,120\r\n`);
    // A tampered stored row: every hostile leading character is neutralised.
    const hostile = buildReportCsv(storedFixture({ range: { from: '=HYPERLINK("http://x")', to: '+1' }, rows: [
      { key: 'funnel.dialed', kind: 'count', value: -3 },
      { key: 'funnel.connected', kind: 'count', value: 4 },
    ] }));
    const cells = hostile.replace('﻿', '').split('\r\n')[1];
    expect(cells).toContain(`'=HYPERLINK`);
    expect(cells).toContain(`'+1`);
    expect(cells).toContain(`'-3`);
    for (const lead of ['=', '+', '-', '@', '\t', '\r']) {
      expect(buildReportCsv(storedFixture({ range: { from: `${lead}x`, to: 'y' } }))).toContain(`'${lead}x`);
    }
    // A row whose key has no fixed label is never written.
    expect(buildReportCsv(storedFixture({ rows: [{ key: 'funnel.unknown', kind: 'count', value: 5 }] })).split('\r\n')).toHaveLength(2);
  });

  it('print view: plain data, fixed sentences, no markup from data', () => {
    const p = buildReportPrint(storedFixture());
    expect(p).toMatchObject({ title: 'Screening funnel, 2026-12-01 to 2026-12-07', from: '2026-12-01', to: '2026-12-07', lines: ['Prepared by HIKU on 2026-12-14 09:30 (IST) from HIKU data you may see.'] });
    expect(JSON.stringify(p)).not.toMatch(/<[a-z/]/i);
    expect(p.rows).toEqual(buildReportCard(storedFixture()).rows);
  });
});

describe('R51: under 50 ms on worst-case input', () => {
  it('source parsing, the card, the CSV and the model view', () => {
    const huge = 'x'.repeat(200_000);
    const bigFunnel = { totals: Object.fromEntries(Array.from({ length: 50_000 }, (_, i) => [`k${i}`, i])), conversions: { dial_to_connect: huge }, refreshed_at: huge, meta: { rollup_refreshed_at: huge } };
    const bigImpact = { pipeline: Array.from({ length: 100_000 }, () => ({ step: huge, reached: 1 })), verdictOutcomes: { rows: Array.from({ length: 100_000 }, () => ({ verdict: huge, total: 1 })) }, meta: { lastPassAt: huge } };
    const stored = storedFixture({ rows: Array.from({ length: 100_000 }, (_, i) => ({ key: i % 2 ? 'funnel.dialed' : huge, kind: 'count' as const, value: i })) });
    const runs: Array<[string, () => unknown]> = [
      ['funnelRows', () => funnelRows(bigFunnel)],
      ['impactRows', () => impactRows(bigImpact)],
      ['card', () => buildReportCard(stored)],
      ['csv', () => buildReportCsv(stored)],
      ['print', () => buildReportPrint(stored)],
      ['model view', () => shapeReport({ report: storedFixture(), card_posted: true })],
    ];
    for (const [name, run] of runs) {
      run();
      expect(timeIt(run), name).toBeLessThan(50);
    }
  });
});
