/**
 * The report tools of slice S7 (design 2.7 and 6; R60 from the S7 review). The design's done-when:
 * the card's numbers equal the source routes' numbers in a fixture test; the numbers guard blocks a
 * planted number that is not in the report and lets the report's numbers through, including a
 * percentage the calculator derived from two of them; grounding sources exclude dates and ids (R48).
 * Review fixes: an unscoped report needs full access (F3, M056: an admin or an interviewer); a job-scoped
 * report has no all-jobs figure (F2); each block names its clock and every rate divides two counts of
 * one block (F4); scope and as-of on the card, CSV and print view, "not available" for a rollup that
 * never ran (S1); one report per turn and 20 a day (S2). Also: the capability switch, roles,
 * ownership, dates, the route's 400 / 403 / 404 / 429 / 500, never a partial report, the export
 * check, CSV formula escaping, the print view as plain data, and the R51 timing budget.
 */

import { describe, expect, it, vi } from 'vitest';
import { checkGrounding, HikuAllowedNumbers } from '../guards/grounding.js';
import { MemoryHikuStore } from '../memory-store.js';
import { buildSystemPrompt, loadSystemPromptText } from '../render.js';
import { MemoryHikuReportStore } from '../report-store.js';
import { HIKU_REPORT_ROW_LABELS, HIKU_REPORT_TEXT } from '../report-messages.js';
import {
  buildReportCard,
  buildReportCsv,
  buildReportPrint,
  funnelBlock,
  impactBlock,
  REPORT_RATES,
  type HikuReportData,
  type HikuStoredReport,
} from '../reports.js';
import { calcComputeTool } from '../tools/calc.js';
import { HikuToolRegistry } from '../tools/registry.js';
import { createReportTools, HIKU_REPORT_ROUTES, REPORT_MEMO_KEY, shapeReport } from '../tools/report-tools.js';
import { AT, CAPS, CONV, execute, expectNoPii, fakeRoutes, JOB, OTHER_USER, PII, ROLE, timeIt, USER } from './s7-helpers.js';

// 2026-12-14 12:00 IST.
const NOW = Date.parse('2026-12-14T06:30:00.000Z');
const NAMES = ['report.agent_performance', 'report.export', 'report.funnel', 'report.job_week', 'report.stakeholder_summary'];
const BUILDERS = ['report.agent_performance', 'report.funnel', 'report.job_week', 'report.stakeholder_summary'];

const TOTALS = {
  entered_parse: 200, parsed_ok: 180, dialed: 120, connected: 73, consent_passed: 70, answered_ge1: 66, scored: 61, qualified: 22, on_hold: 25,
  disqualified: 14, human_review: 3, attempts_total: 300, connects_total: 90, hr_qualified: 4, hr_disqualified: 1, hr_awaiting: 9, hr_unknown: 0, candidates_total: 210, total_call_seconds: 98765,
};
/** The funnel route's answer: it states the filter it applied (what the query asked). */
function funnelAnswer(url?: URL, meta: Record<string, unknown> = {}) {
  return {
    range: { from: '2026-12-01', to: '2026-12-07' },
    totals: TOTALS,
    conversions: { dial_to_connect: 73 / 120, scored_to_qualified: 22 / 61, hr_advance_rate: 0.8 },
    series: [{ cohort_day: '2026-12-01', dialed: 5, median_ttfc_sec: 444, note: PII.name }],
    refreshed_at: '2026-12-07T10:00:00+00:00',
    meta: { hr_tracking_configured: true, schema_current: true, rollup_refreshed_at: '2026-12-14T04:00:00.000Z', rollup_freshness_known: true, refresh_window_days: 35, ...meta },
    filters: { role_id: url?.searchParams.get('role_id') ?? null, job_id: url?.searchParams.get('job_id') ?? null },
  };
}

const STEPS = ['came_in', 'called', 'connected', 'scored', 'decided', 'moved_forward', 'r1', 'r2', 'offer', 'hired'];
const REACHED = [150, 140, 90, 61, 55, 30, 12, 5, 2, 1];
function impactAnswer(url?: URL) {
  return {
    ok: true,
    meta: { generatedAt: '2026-12-14T06:00:00.000Z', timezone: 'Asia/Kolkata', progressEnabled: true, lastPassAt: '2026-12-14T05:00:00.000Z', coverage: { checked: 140, total: 150 }, staleRows: 0, labelsConfigured: true, unlabelledStages: 0, minTimingN: 5 },
    filters: { from: '2026-12-01', to: '2026-12-07', job: url?.searchParams.get('job') ?? null, jobs: [{ id: JOB, label: PII.label }] },
    pipeline: STEPS.map((step, i) => ({ step, label: `Label ${step}`, reached: REACHED[i], ofPrevious: 0.9, ofCameIn: 0.5, stillHere: 3, droppedHere: 1 })),
    verdictOutcomes: { columns: [], rows: [
      { verdict: 'select', label: 'Select', total: 22, cells: {} }, { verdict: 'borderline', label: 'B', total: 25, cells: {} },
      { verdict: 'reject', label: 'R', total: 14, cells: {} }, { verdict: 'held', label: 'H', total: 2, cells: {} }, { verdict: 'none', label: 'N', total: 4, cells: {} },
    ] },
    leaves: [{ stageId: 's', stageTitle: PII.label, milestone: null, archived: 3, byReasonType: {}, topReasons: [{ text: PII.reason, count: 3 }] }],
    timings: [], cohorts: [], byJob: [{ jobId: JOB, label: PII.label, cameIn: 150, shares: {} }],
  };
}
const assessedAnswer = { assessed_count: 61, average_score: 2.9, recommendation_distribution: { advance: 20, hold: 25, reject: 16 } };
// The job's and the agent's names as the owner-scoped routes give them (text other people wrote).
const JOB_NAME = 'Sales Advisor 777, Pune';
const AGENT_TITLE = 'Closer 888 desk';
const jobsAnswer = { jobs: [{ id: JOB, name: JOB_NAME, status: 'enabled', role_id: ROLE }] };
const roleAnswer = { id: ROLE, title: AGENT_TITLE, jd: PII.resume, owner_id: USER };

function world(opts: { clock?: () => number; postCard?: ReturnType<typeof vi.fn>; memo?: Map<string, unknown> } = {}) {
  const mem = new MemoryHikuStore(() => NOW);
  const reports = new MemoryHikuReportStore(mem);
  const routes = fakeRoutes(Object.values(HIKU_REPORT_ROUTES));
  routes.answers.set('/api/funnel/summary', { status: 200, body: (u: URL) => funnelAnswer(u) });
  routes.answers.set('/api/impact/summary', { status: 200, body: (u: URL) => impactAnswer(u) });
  routes.answers.set('/api/candidates/summary', { status: 200, body: assessedAnswer });
  routes.answers.set('/api/candidates/ashby-jobs', { status: 200, body: jobsAnswer });
  routes.answers.set(`/api/roles/${ROLE}`, { status: 200, body: roleAnswer });
  const postCard = opts.postCard ?? vi.fn(async () => undefined);
  const notices: string[] = [];
  const notice = async (t: string) => { notices.push(t); };
  const list = createReportTools({
    routes: routes.client, reports, postCard: postCard as never, clock: opts.clock ?? (() => NOW),
    turnMemo: opts.memo ? () => opts.memo! : undefined,
  });
  return { mem, reports, routes, postCard, list, notices, notice, registry: new HikuToolRegistry(list) };
}

const WEEK = { from: '2026-12-01', to: '2026-12-07' };
const stored = (w: ReturnType<typeof world>) => [...w.reports.rows.values()];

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
    const { outcome } = await execute(w.registry, 'report.funnel', { ...WEEK, role_id: ROLE }, { role: 'viewer' });
    expect(outcome).toMatchObject({ kind: 'refused', code: 'role_not_allowed' });
    const ok = await execute(w.registry, 'report.funnel', { ...WEEK, role_id: ROLE }, { role: 'interviewer' });
    expect(ok.outcome.kind).toBe('ok');
  });
});

describe('scope per role and kind (R60, review F3)', () => {
  it('an interviewer asking for an all-jobs report gets the one an admin gets (M056)', async () => {
    for (const tool of ['report.job_week', 'report.funnel', 'report.stakeholder_summary']) {
      const built = [];
      for (const role of ['interviewer', 'admin'] as const) {
        const w = world();
        const { outcome } = await execute(w.registry, tool, WEEK, { role, notice: w.notice });
        expect(outcome.kind, `${tool} ${role}`).toBe('ok');
        expect(w.notices).toEqual([]);
        built.push({ seen: w.routes.seen, data: stored(w)[0].data });
      }
      expect(built[0], tool).toEqual(built[1]);
      expect(built[0].data.scope).toEqual({ job_id: null, role_id: null });
    }
  });

  it('without full access an all-jobs report is scope_required: the fixed notice, no request, nothing stored', async () => {
    for (const tool of ['report.job_week', 'report.funnel', 'report.stakeholder_summary']) {
      const w = world();
      const def = w.registry.get(tool)!;
      const outcome = await def.handler(WEEK as never, { userId: USER, role: 'viewer', conversationId: CONV, turnId: 'turn-1', notice: w.notice } as never);
      expect(outcome, tool).toMatchObject({ status: 'failed', code: 'scope_required' });
      expect(w.notices).toEqual([HIKU_REPORT_TEXT.scopeRequired]);
      expect(HIKU_REPORT_TEXT.scopeRequired).toBe('I can only report on your own jobs. Tell me which job or agent.');
      expect(w.routes.seen).toEqual([]);
      expect(w.reports.rows.size).toBe(0);
    }
  });

  it('an admin may leave the scope out; an interviewer naming a job or an agent reads it first, then the summaries', async () => {
    for (const tool of ['report.job_week', 'report.funnel', 'report.stakeholder_summary']) {
      const w = world();
      expect((await execute(w.registry, tool, WEEK, { role: 'admin' })).outcome.kind, tool).toBe('ok');
      expect(stored(w)[0].data.scope).toEqual({ job_id: null, role_id: null });
    }
    const cases: Array<[string, Record<string, unknown>, string[]]> = [
      ['report.job_week', { ...WEEK, job_id: JOB }, ['/api/candidates/ashby-jobs', `/api/impact/summary?from=2026-12-01&job=${JOB}&to=2026-12-07`, `/api/funnel/summary?from=2026-12-01&job_id=${JOB}&to=2026-12-07`]],
      ['report.stakeholder_summary', { ...WEEK, job_id: JOB }, ['/api/candidates/ashby-jobs', `/api/impact/summary?from=2026-12-01&job=${JOB}&to=2026-12-07`, `/api/funnel/summary?from=2026-12-01&job_id=${JOB}&to=2026-12-07`]],
      ['report.funnel', { ...WEEK, job_id: JOB }, ['/api/candidates/ashby-jobs', `/api/funnel/summary?from=2026-12-01&job_id=${JOB}&to=2026-12-07`]],
      ['report.funnel', { ...WEEK, role_id: ROLE }, [`/api/roles/${ROLE}`, `/api/funnel/summary?from=2026-12-01&role_id=${ROLE}&to=2026-12-07`]],
      ['report.agent_performance', { ...WEEK, role_id: ROLE }, [`/api/roles/${ROLE}`, `/api/funnel/summary?from=2026-12-01&role_id=${ROLE}&to=2026-12-07`]],
    ];
    for (const [tool, args, seen] of cases) {
      const w = world();
      const { outcome } = await execute(w.registry, tool, args, { role: 'interviewer' });
      expect(outcome.kind, tool).toBe('ok');
      expect(w.routes.seen, tool).toEqual(seen);
    }
  });

  it("another owner's agent or job: the owner check fails first, no summary read, nothing stored", async () => {
    const a = world();
    a.routes.answers.delete(`/api/roles/${ROLE}`);
    for (const tool of ['report.agent_performance', 'report.funnel']) {
      const { outcome } = await execute(a.registry, tool, { ...WEEK, role_id: ROLE }, { role: 'interviewer' });
      expect(outcome, tool).toMatchObject({ kind: 'failed', code: 'not_found', httpStatus: 404 });
    }
    expect(a.routes.seen).toEqual([`/api/roles/${ROLE}`, `/api/roles/${ROLE}`]);
    const j = world();
    j.routes.answers.set('/api/candidates/ashby-jobs', { status: 200, body: { jobs: [] } });
    for (const tool of ['report.job_week', 'report.stakeholder_summary', 'report.funnel']) {
      const { outcome } = await execute(j.registry, tool, { ...WEEK, job_id: JOB }, { role: 'interviewer' });
      expect(outcome, tool).toMatchObject({ kind: 'failed', code: 'not_found' });
    }
    expect(j.routes.seen.every((p) => p === '/api/candidates/ashby-jobs')).toBe(true);
    expect(a.reports.rows.size + j.reports.rows.size).toBe(0);
  });

  it('refuses role_id and job_id together on the funnel', () => {
    const { registry } = world();
    expect(registry.check({ tool: 'report.funnel', args: { ...WEEK, role_id: ROLE, job_id: JOB } }, { role: 'admin', capabilities: CAPS })).toMatchObject({ ok: false, code: 'invalid_args' });
  });
});

describe('the stored report and its card equal the source routes (design S7 done-when)', () => {
  it('admin, all jobs: every card value is the source number; blocks name their clocks; the all-time block is labelled', async () => {
    const w = world();
    const { outcome, recorder } = await execute(w.registry, 'report.stakeholder_summary', WEEK, { role: 'admin' });
    expect(outcome.kind).toBe('ok');
    expect(w.routes.seen).toEqual(['/api/impact/summary?from=2026-12-01&to=2026-12-07', '/api/funnel/summary?from=2026-12-01&to=2026-12-07', '/api/candidates/summary']);
    const [report] = stored(w);
    expect(report).toMatchObject({ ownerId: USER, conversationId: CONV, kind: 'stakeholder_summary', params: { from: '2026-12-01', to: '2026-12-07', job_id: null } });
    expect(report.data.blocks.map((b) => [b.source, b.clock, b.as_of])).toEqual([
      ['impact', 'ist_days', '2026-12-14T05:00:00.000Z'], ['funnel', 'utc_days', '2026-12-14T04:00:00.000Z'], ['candidates', 'all_time', null],
    ]);
    expect(report.sources).toEqual([
      { source: 'impact', clock: 'ist_days', path: '/api/impact/summary' },
      { source: 'funnel', clock: 'utc_days', path: '/api/funnel/summary' },
      { source: 'candidates', clock: 'all_time', path: '/api/candidates/summary' },
    ]);

    expect(w.postCard).toHaveBeenCalledTimes(1);
    const [, card, body] = w.postCard.mock.calls[0] as [unknown, Record<string, unknown>, string];
    expect(card).toEqual(buildReportCard(report));
    expect(card).toMatchObject({ type: 'report', title: 'Stakeholder summary, 2026-12-01 to 2026-12-07', scope: 'All jobs', scope_id: null, exports: ['csv', 'print'] });
    expect(body).toBe('Stakeholder summary, 2026-12-01 to 2026-12-07');
    const blocks = card.blocks as Array<{ heading: string; note: string; as_of: string; rows: Array<{ label: string; value: unknown }> }>;
    expect(blocks.map((b) => [b.heading, b.note, b.as_of])).toEqual([
      ['Pipeline and verdicts, by the day candidates came in', 'These figures follow the candidates who came in on these days (IST days), however much later they were scored. Verdict counts leave out candidates whose result is blocked from use.', 'Data as of 2026-12-14 10:30 (IST)'],
      ['Screening funnel, by the day candidates entered HIKU', 'These figures follow the candidates who entered HIKU on these days (UTC days, not IST days), however much later they were called or scored. Verdict counts include candidates whose result is blocked from use.', 'Data as of 2026-12-14 09:30 (IST)'],
      ['All-time screening results', 'All time, every job you can see; not limited to these dates.', 'Data as of: not available'],
    ]);
    const L = HIKU_REPORT_ROW_LABELS;
    const funnelRows = new Map(blocks[1].rows.map((r) => [r.label, r.value]));
    for (const k of ['dialed', 'connected', 'scored', 'qualified', 'on_hold', 'disqualified', 'attempts_total'] as const) expect(funnelRows.get(L[`funnel.${k}`]), k).toBe(TOTALS[k]);
    expect(funnelRows.get(L['funnel.dial_to_connect'])).toBe('60.8% (73 of 120)');
    const impactRows = new Map(blocks[0].rows.map((r) => [r.label, r.value]));
    STEPS.forEach((s, i) => expect(impactRows.get(L[`impact.${s}`]), s).toBe(REACHED[i]));
    expect(impactRows.get(L['impact.verdict_select'])).toBe(22);
    expect(blocks[2].rows.map((r) => r.label)).toEqual([
      'Assessed (all time, all jobs you can see)', 'Average score (all time, all jobs you can see)', 'Select (all time, all jobs you can see)',
      'Borderline (all time, all jobs you can see)', 'Reject (all time, all jobs you can see)',
    ]);
    expect(blocks[2].rows[1].value).toBe(2.9);

    // The model: id, scope and the CARD's figures (its labels and its values), block by block with each
    // clock (run-5 finding A1): no internal key, no raw ratio; no personal data.
    expect(outcome.kind === 'ok' && outcome.result.data).toMatchObject({
      report_id: report.id, kind: 'stakeholder_summary', from: '2026-12-01', to: '2026-12-07', scope: { job_id: null, role_id: null }, card_posted: true,
      blocks: [
        { heading: 'Pipeline and verdicts, by the day candidates came in', clock: 'ist_days', as_of: 'Data as of 2026-12-14 10:30 (IST)', figures: { [L['impact.came_in']]: 150, [L['impact.verdict_select']]: 22 } },
        { heading: 'Screening funnel, by the day candidates entered HIKU', clock: 'utc_days', figures: { [L['funnel.dialed']]: 120, [L['funnel.dial_to_connect']]: '60.8% (73 of 120)' } },
        { clock: 'all_time', figures: { [L['assessed.count']]: 61 } },
      ],
    });
    const modelBlocks = (outcome.kind === 'ok' ? outcome.result.data.blocks : []) as Array<{ figures: Record<string, unknown> }>;
    // Exactly the card's rows, in its order and with its values.
    expect(modelBlocks.map((m) => Object.entries(m.figures))).toEqual(blocks.map((c) => c.rows.map((r) => [r.label, r.value])));
    const modelText = JSON.stringify(modelBlocks);
    expect(modelText).not.toMatch(/\d\.\d{3,}/);
    expect(modelText).not.toMatch(/dial_to_connect|entered_parse|came_in"/);
    expectNoPii([outcome, recorder.rows, report, card]);
  });

  it('a job-scoped report has no all-jobs figure and never reads the candidates summary (review F2)', async () => {
    for (const role of ['admin', 'interviewer'] as const) {
      const w = world();
      expect((await execute(w.registry, 'report.stakeholder_summary', { ...WEEK, job_id: JOB }, { role })).outcome.kind).toBe('ok');
      const [report] = stored(w);
      expect(report.data.blocks.map((b) => b.source)).toEqual(['impact', 'funnel']);
      expect(w.routes.seen).not.toContain('/api/candidates/summary');
      const card = buildReportCard(report);
      expect(card).toMatchObject({ scope: `One job: ${JOB_NAME}`, scope_id: JOB });
      expect(JSON.stringify(card)).not.toContain('all jobs you can see');
    }
  });

  it('every rate divides two counts of ONE block, the same window (review F4)', () => {
    const block = funnelBlock(funnelAnswer());
    for (const row of block.rows.filter((r) => r.kind === 'ratio')) {
      const [num, den] = REPORT_RATES[row.key];
      expect(num.split('.')[0], row.key).toBe(block.source);
      expect(den.split('.')[0], row.key).toBe(block.source);
      expect(row.numerator).toBe(block.rows.find((r) => r.key === num)!.value);
      expect(row.denominator).toBe(block.rows.find((r) => r.key === den)!.value);
    }
    expect(impactBlock(impactAnswer()).rows.every((r) => r.kind !== 'ratio')).toBe(true);
    expect(Object.keys(REPORT_RATES).every((k) => REPORT_RATES[k].every((part) => part.split('.')[0] === k.split('.')[0]))).toBe(true);
  });

  it('a source that applied another filter than the one asked is bad_source; nothing stored', async () => {
    const w = world();
    // An older API that ignores job_id answers the unfiltered funnel: never shown under a job's name.
    w.routes.answers.set('/api/funnel/summary', { status: 200, body: funnelAnswer() });
    expect((await execute(w.registry, 'report.job_week', { ...WEEK, job_id: JOB })).outcome).toMatchObject({ kind: 'failed', code: 'bad_source' });
    expect(w.reports.rows.size).toBe(0);
  });

  it('a rollup that never ran reads "not available", never zero; an unknown freshness keeps the counts (review S1)', () => {
    const never = funnelBlock(funnelAnswer(undefined, { rollup_refreshed_at: null, rollup_freshness_known: true }));
    expect(never.rows.every((r) => r.value === null)).toBe(true);
    expect(never.as_of).toBeNull();
    const card = buildReportCard({ id: 'r', kind: 'funnel', data: { kind: 'funnel', range: WEEK, scope: { job_id: null, role_id: null }, blocks: [never] } });
    const blocks = card.blocks as Array<{ as_of: string; rows: Array<{ value: unknown }> }>;
    expect(blocks[0].as_of).toBe('Data as of: not available');
    expect(blocks[0].rows.every((r) => r.value === 'not available')).toBe(true);
    const unknown = funnelBlock(funnelAnswer(undefined, { rollup_refreshed_at: null, rollup_freshness_known: false }));
    expect(unknown.as_of).toBeNull();
    expect(unknown.rows.find((r) => r.key === 'funnel.dialed')?.value).toBe(120);
  });
});

describe('the numbers guard and the report (design 6.3; R48)', () => {
  async function grounded() {
    const w = world();
    const { outcome, recorder } = await execute(w.registry, 'report.funnel', { ...WEEK, role_id: ROLE }, { role: 'interviewer' });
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
    expect(checkGrounding('Borderline is 13.64% above Select.', allowed).ok).toBe(false);
    const ctx = { userId: USER, role: 'admin' as const, conversationId: CONV, turnId: 't', step: 1, idx: 0, callId: 'c', signal: new AbortController().signal, grounding: allowed };
    const ok = await calcComputeTool.handler({ op: 'percent_change', operands: [22, 25], decimals: 2 }, ctx);
    expect(ok).toMatchObject({ status: 'ok', raw: { result: 13.64 } });
    allowed.addJson(calcComputeTool.shaper((ok as { raw: unknown }).raw, { op: 'percent_change', operands: [22, 25], decimals: 2 }).data);
    expect(checkGrounding('Borderline is 13.64% above Select.', allowed).ok).toBe(true);
    expect(await calcComputeTool.handler({ op: 'ratio', operands: [73, 120], decimals: 2 }, ctx)).toMatchObject({ status: 'ok', raw: { result: 0.61 } });
    expect(await calcComputeTool.handler({ op: 'ratio', operands: [95, 120], decimals: 2 }, ctx)).toEqual({ status: 'failed', code: 'operand_not_grounded' });
  });

  it('never harvests dates, ids or times from a stored report (R48)', async () => {
    const { allowed } = await grounded();
    for (const planted of ['We had 2026 calls.', 'Exactly 12 of them were urgent and 13 more.', 'It took 17 minutes.', 'Some 44444444 calls.']) {
      expect(checkGrounding(planted, allowed).ok, planted).toBe(false);
    }
  });
});

describe('dates and failures', () => {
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

describe('limits (review S2)', () => {
  it('one report call per turn: a second, of any kind, is already_reported with the first id and makes no request', async () => {
    const memo = new Map<string, unknown>();
    const w = world({ memo });
    expect((await execute(w.registry, 'report.funnel', WEEK)).outcome.kind).toBe('ok');
    const first = stored(w)[0].id;
    expect(memo.get(REPORT_MEMO_KEY)).toBe(first);
    const seen = w.routes.seen.length;
    for (const tool of BUILDERS) {
      const { outcome } = await execute(w.registry, tool, { ...WEEK, ...(tool === 'report.agent_performance' ? { role_id: ROLE } : {}) });
      expect(outcome, tool).toMatchObject({ kind: 'failed', code: 'already_reported', detail: { report_id: first } });
    }
    expect(w.routes.seen.length).toBe(seen);
    expect(w.reports.rows.size).toBe(1);
    // A first call that failed still uses the turn's one report call.
    const m2 = new Map<string, unknown>();
    const w2 = world({ memo: m2 });
    w2.routes.answers.delete(`/api/roles/${ROLE}`);
    expect((await execute(w2.registry, 'report.funnel', { ...WEEK, role_id: ROLE }, { role: 'interviewer' })).outcome).toMatchObject({ code: 'not_found' });
    expect((await execute(w2.registry, 'report.funnel', { ...WEEK, role_id: ROLE }, { role: 'interviewer' })).outcome).toMatchObject({ code: 'already_reported' });
  });

  it('20 stored reports today: daily_report_limit with the fixed notice; yesterday does not count; an unreadable count refuses', async () => {
    const w = world();
    const data: HikuReportData = { kind: 'funnel', range: WEEK, scope: { job_id: null, role_id: null }, blocks: [] };
    for (let i = 0; i < 20; i += 1) await w.reports.insertReport({ ownerId: USER, conversationId: CONV, kind: 'funnel', params: {}, data, sources: [] });
    const { outcome } = await execute(w.registry, 'report.funnel', WEEK, { notice: w.notice });
    expect(outcome).toMatchObject({ kind: 'failed', code: 'daily_report_limit' });
    expect(w.notices).toEqual([HIKU_REPORT_TEXT.dailyLimit]);
    expect(w.routes.seen).toEqual([]);
    // Another user is not limited by these.
    w.routes.client.openTurn('turn-other', { token: ['other', 'test', 'bearer'].join('-'), userId: OTHER_USER, clientIp: null });
    expect((await execute(w.registry, 'report.funnel', WEEK, { userId: OTHER_USER, turnId: 'turn-other' })).outcome.kind).toBe('ok');
    // Moved to yesterday, they no longer count.
    for (const r of w.reports.rows.values()) if (r.ownerId === USER) r.generatedAt = '2026-12-13T12:00:00.000Z';
    expect((await execute(w.registry, 'report.funnel', WEEK)).outcome.kind).toBe('ok');
    const down = world();
    down.reports.failOn.add('report_count');
    expect((await execute(down.registry, 'report.funnel', WEEK)).outcome).toMatchObject({ kind: 'failed', code: 'report_unavailable' });
  });
});

describe('report.export (the model checks; the web downloads)', () => {
  it('only a report of this chat owned by this user; another chat, another owner or an id never shown is not_found', async () => {
    const w = world();
    await execute(w.registry, 'report.funnel', WEEK);
    const mine = stored(w)[0];
    const ok = await execute(w.registry, 'report.export', { report_id: mine.id, format: 'csv' });
    expect(ok.outcome).toMatchObject({ kind: 'ok', result: { data: { report_id: mine.id, kind: 'funnel', format: 'csv', ready: true } } });

    const otherChat = await w.reports.insertReport({ ownerId: USER, conversationId: '99999999-9999-4999-8999-999999999999', kind: 'funnel', params: WEEK, data: mine.data, sources: [] });
    const otherOwner = await w.reports.insertReport({ ownerId: OTHER_USER, conversationId: CONV, kind: 'funnel', params: WEEK, data: mine.data, sources: [] });
    for (const id of [otherChat.id, otherOwner.id, '12345678-1234-4234-8234-123456789012']) {
      const r = await execute(w.registry, 'report.export', { report_id: id, format: 'print' });
      expect(r.outcome, id).toMatchObject({ kind: 'failed', code: 'not_found' });
    }
    const admin = await execute(w.registry, 'report.export', { report_id: otherOwner.id, format: 'csv' }, { role: 'admin' });
    expect(admin.outcome).toMatchObject({ kind: 'failed', code: 'not_found' });
  });
});

function storedFixture(over: Partial<HikuReportData> = {}): HikuStoredReport {
  return {
    id: '12345678-1234-4234-8234-123456789012', conversationId: CONV, ownerId: USER, kind: 'funnel', params: WEEK, sources: [], generatedAt: '2026-12-14T04:00:00.000Z',
    data: { kind: 'funnel', range: { ...WEEK }, scope: { job_id: null, role_id: ROLE }, blocks: [funnelBlock(funnelAnswer())], ...over },
  };
}

describe('CSV and print view', () => {
  it('CSV: fixed header, one line per figure with scope, block, clock and as-of; formula-neutralised; BOM and CRLF', () => {
    const csv = buildReportCsv(storedFixture());
    expect(csv.startsWith('\uFEFFreport,scope,scope_id,from,to,block,clock,data_as_of,figure,value,numerator,denominator\r\n')).toBe(true);
    const prefix = `"Screening funnel, 2026-12-01 to 2026-12-07",One agent: ${ROLE},${ROLE},2026-12-01,2026-12-07,"Screening funnel, by the day candidates entered HIKU","These figures follow the candidates who entered HIKU on these days (UTC days, not IST days), however much later they were called or scored. Verdict counts include candidates whose result is blocked from use.",Data as of 2026-12-14 09:30 (IST)`;
    expect(csv).toContain(`${prefix},Candidates dialled,120,,\r\n`);
    expect(csv).toContain(`${prefix},"Reached, of dialled",${73 / 120},73,120\r\n`);
    const hostile = buildReportCsv(storedFixture({ range: { from: '=HYPERLINK("http://x")', to: '+1' }, blocks: [{ source: 'funnel', clock: 'utc_days', as_of: null, rows: [
      { key: 'funnel.dialed', kind: 'count', value: -3 },
    ] }] }));
    const cells = hostile.replace('\uFEFF', '').split('\r\n')[1];
    expect(cells).toContain(`'=HYPERLINK`);
    expect(cells).toContain(`'+1`);
    expect(cells).toContain(`'-3`);
    for (const lead of ['=', '+', '-', '@', '\t', '\r']) {
      expect(buildReportCsv(storedFixture({ range: { from: `${lead}x`, to: 'y' } }))).toContain(`'${lead}x`);
    }
    expect(buildReportCsv(storedFixture({ blocks: [{ source: 'funnel', clock: 'utc_days', as_of: null, rows: [{ key: 'funnel.unknown', kind: 'count', value: 5 }] }] })).split('\r\n')).toHaveLength(2);
  });

  it('print view: plain data, fixed sentences, scope, blocks with clock and as-of, no markup from data', () => {
    const p = buildReportPrint(storedFixture());
    expect(p).toMatchObject({ title: 'Screening funnel, 2026-12-01 to 2026-12-07', scope: `One agent: ${ROLE}`, scope_id: ROLE, from: '2026-12-01', to: '2026-12-07', lines: ['Prepared by HIKU on 2026-12-14 09:30 (IST) from HIKU data you may see.'] });
    expect(JSON.stringify(p)).not.toMatch(/<[a-z/]/i);
    expect(p.blocks).toEqual(buildReportCard(storedFixture()).blocks);
  });
});

describe('R51: under 50 ms on worst-case input', () => {
  it('source parsing, the card, the CSV and the model view', () => {
    const huge = 'x'.repeat(200_000);
    const bigFunnel = { totals: Object.fromEntries(Array.from({ length: 50_000 }, (_, i) => [`k${i}`, i])), conversions: { dial_to_connect: huge }, refreshed_at: huge, meta: { rollup_refreshed_at: huge, rollup_freshness_known: true }, filters: { role_id: null, job_id: null } };
    const bigImpact = { pipeline: Array.from({ length: 100_000 }, () => ({ step: huge, reached: 1 })), verdictOutcomes: { rows: Array.from({ length: 100_000 }, () => ({ verdict: huge, total: 1 })) }, meta: { lastPassAt: huge }, filters: { job: null } };
    const manyRows = Array.from({ length: 100_000 }, (_, i) => ({ key: i % 2 ? 'funnel.dialed' : huge, kind: 'count' as const, value: i }));
    const report = storedFixture({ blocks: Array.from({ length: 1_000 }, () => ({ source: 'funnel' as const, clock: 'utc_days' as const, as_of: huge, rows: manyRows })) });
    const runs: Array<[string, () => unknown]> = [
      ['funnelBlock', () => funnelBlock(bigFunnel)],
      ['impactBlock', () => impactBlock(bigImpact)],
      ['card', () => buildReportCard(report)],
      ['csv', () => buildReportCsv(report)],
      ['print', () => buildReportPrint(report)],
      ['model view', () => shapeReport({ report, card_posted: true })],
    ];
    for (const [name, run] of runs) {
      run();
      expect(Math.min(timeIt(run), timeIt(run), timeIt(run)), name).toBeLessThan(50);
    }
  });
});

describe('the scope names the job or agent (follow-up 1)', () => {
  it('the title the server read is stored in params, shown on the card, CSV and print, and never reaches the model or the numbers guard', async () => {
    const w = world();
    const { outcome, recorder } = await execute(w.registry, 'report.job_week', { ...WEEK, job_id: JOB }, { role: 'interviewer' });
    expect(outcome.kind).toBe('ok');
    const [report] = stored(w);
    expect(report.params).toMatchObject({ job_id: JOB, scope_title: JOB_NAME });
    expect(JSON.stringify(report.data)).not.toContain('Sales Advisor');
    const card = w.postCard.mock.calls[0][1] as Record<string, unknown>;
    expect(card).toMatchObject({ title: 'Job report, 2026-12-01 to 2026-12-07', scope: `One job: ${JOB_NAME}`, scope_id: JOB });
    expect(buildReportPrint(report)).toMatchObject({ scope: `One job: ${JOB_NAME}`, scope_id: JOB });
    expect(buildReportCsv(report)).toContain(`,"One job: ${JOB_NAME}",${JOB},2026-12-01,`);
    // The model and the stored result summary: ids only, never the name.
    // (Words only: a random report id may hold any digits; the number is checked by the guard below.)
    for (const leak of ['Sales Advisor', 'Pune']) {
      expect(JSON.stringify(outcome), leak).not.toContain(leak);
      expect(JSON.stringify(recorder.rows), leak).not.toContain(leak);
    }
    const allowed = new HikuAllowedNumbers();
    const sources = await w.mem.listGroundingSources(CONV, '2000-01-01T00:00:00.000Z', 100);
    for (const r of sources.reports) allowed.addJson(r);
    for (const row of recorder.rows) if (row.resultSummary) allowed.addJson(row.resultSummary);
    expect(checkGrounding('We called 777 people.', allowed).ok).toBe(false);

    const agent = world();
    expect((await execute(agent.registry, 'report.agent_performance', { ...WEEK, role_id: ROLE }, { role: 'interviewer' })).outcome.kind).toBe('ok');
    expect(buildReportCard(stored(agent)[0])).toMatchObject({ scope: `One agent: ${AGENT_TITLE}`, scope_id: ROLE });
    expect(JSON.stringify(agent.postCard.mock.calls[0][1])).toContain(AGENT_TITLE);
  });

  it('a title is cleaned and capped; a hostile title is formula-escaped in the CSV; a missing title or an old row falls back to the id', async () => {
    const hostile = world();
    hostile.routes.answers.set('/api/candidates/ashby-jobs', { status: 200, body: { jobs: [{ id: JOB, name: `=HYPERLINK("x")\u0007 ${'y'.repeat(300)}` }] } });
    await execute(hostile.registry, 'report.job_week', { ...WEEK, job_id: JOB });
    const [report] = stored(hostile);
    const title = report.params.scope_title as string;
    expect(title.length).toBeLessThanOrEqual(121);
    expect(title).not.toContain('\u0007');
    const line = buildReportCsv(report).replace('\uFEFF', '').split('\r\n')[1];
    // The scope cell starts with the fixed phrase, so a title can never lead a cell; quoting still applies.
    expect(line).toContain(`"One job: =HYPERLINK(""x"")`);
    const cellOf = (t: string) => buildReportCsv({ ...report, params: { scope_title: t } }).split('\r\n')[1];
    expect(cellOf('@cmd')).toContain(`,One job: @cmd,${JOB},`);

    const untitled = world();
    untitled.routes.answers.set('/api/candidates/ashby-jobs', { status: 200, body: { jobs: [{ id: JOB, name: null }] } });
    await execute(untitled.registry, 'report.job_week', { ...WEEK, job_id: JOB });
    expect(buildReportCard(stored(untitled)[0]).scope).toBe(`One job: ${JOB}`);
    // A row stored before titles existed (no scope_title in params) still renders.
    expect(buildReportCard({ ...stored(untitled)[0], params: { from: WEEK.from, to: WEEK.to, job_id: JOB } })).toMatchObject({ scope: `One job: ${JOB}`, scope_id: JOB });
    expect(buildReportCard({ ...stored(untitled)[0], params: undefined as never }).scope).toBe(`One job: ${JOB}`);
  });
});
