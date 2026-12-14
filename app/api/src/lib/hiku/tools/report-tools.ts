/**
 * Ask Hiku: the report tools of slice S7 (design 2.7 and 6; rulings R33, R42, R48, R51, R54).
 *
 *   report.job_week             impact + funnel summaries for a window (at most 31 days), one Ashby job or all
 *   report.agent_performance    the funnel summary of one agent (role) for a window (at most 31 days)
 *   report.funnel               the funnel summary for a window (at most 92 days)
 *   report.stakeholder_summary  impact + funnel + all-time screening results (at most 92 days), one job or all
 *   report.export               checks a report of THIS chat can be exported as csv or print
 *
 * All interviewer and admin, class `read` (nothing in the product changes; a report is a row of
 * Hiku's own), on the `reports` capability (HIKU_REPORTS_ENABLED, default off): with it off the tools
 * are in the catalogue (the same bytes for everyone, R20) but never enabled for the model, and a call
 * is refused `switched_off` before any request.
 *
 * Every read goes through the loopback route client with the user's own token, so each summary is
 * exactly what the page would show this person. Ownership is checked FIRST through an owner-scoped
 * route (the funnel route itself takes any role id, a known gap): an agent through GET /api/roles/:id
 * (404 for another owner's agent), a job through GET /api/candidates/ashby-jobs (an interviewer sees
 * only the mappings they own). Any failed read fails the whole report (never a partial one).
 *
 * Dates: from <= to, real calendar days, `to` no later than today (IST), and the span capped. The
 * report is stored (`hiku_reports`, owner and chat), its card posted from the STORED row (R33), and
 * the model is given only the stored figures (each a grounding source through the stored report and
 * the call's result summary; R48).
 */

import { z } from 'zod';
import type { HikuRouteClient, HikuRouteSpec } from '../route-client.js';
import { HIKU_READ_ROUTES, UUID_PARAM_RE } from '../route-client.js';
import type { HikuReportStore } from '../report-store.js';
import { reportTitle, type HikuReportKind } from '../report-messages.js';
import {
  assessedRows,
  buildReportCard,
  funnelRows,
  HIKU_REPORT_EXPORT_FORMATS,
  HikuReportSourceError,
  impactRows,
  istToday,
  reportFigures,
  type HikuReportData,
  type HikuReportRow,
  type HikuStoredReport,
} from '../reports.js';
import type { HikuHandlerResult, HikuShapedResult, HikuToolContext, HikuToolDefinition } from './registry.js';
import { daySchema, spanDays } from './monitor-tools.js';

/** The routes the report tools read (added to the route client's closed list). GET only. */
export const HIKU_REPORT_ROUTES = Object.freeze({
  funnelSummary: { method: 'GET', template: '/api/funnel/summary', params: {}, query: { from: 'day', to: 'day', role_id: 'uuid', job_id: 'uuid' } },
  impactSummary: { method: 'GET', template: '/api/impact/summary', params: {}, query: { from: 'day', to: 'day', job: 'uuid' } },
  candidatesSummary: { method: 'GET', template: '/api/candidates/summary', params: {} },
  ashbyJobs: { method: 'GET', template: '/api/candidates/ashby-jobs', params: {} },
  roleGet: HIKU_READ_ROUTES.roleGet,
} as const satisfies Record<string, HikuRouteSpec>);

export const REPORT_SHORT_MAX_DAYS = 31;
export const REPORT_LONG_MAX_DAYS = 92;

export interface HikuReportToolDeps {
  routes: Pick<HikuRouteClient, 'call'>;
  reports: Pick<HikuReportStore, 'insertReport' | 'getReport'>;
  /** Post a server-built card (and its fixed body) in the turn's chat; throws when it cannot. */
  postCard: (ctx: HikuToolContext, card: Record<string, unknown>, body: string) => Promise<void>;
  clock: () => number;
}

const STAFF = ['admin', 'interviewer'] as const;
const R = HIKU_REPORT_ROUTES;
const uuid = z.string().length(36).regex(UUID_PARAM_RE);

/** A window of IST days: real days, from <= to, at most `maxDays`, `to` not after today (IST). */
function rangeShape(maxDays: number, clock: () => number) {
  return {
    check: (v: { from: string; to: string }, ctx: z.RefinementCtx) => {
      if (v.from > v.to) ctx.addIssue({ code: 'custom', path: ['from'], message: 'from must not be after to' });
      else if (spanDays(v.from, v.to) > maxDays) ctx.addIssue({ code: 'custom', path: ['to'], message: `at most ${maxDays} days` });
      if (v.to > istToday(clock())) ctx.addIssue({ code: 'custom', path: ['to'], message: 'to must not be after today (IST)' });
    },
  };
}

function failed(code: string, httpStatus?: number): HikuHandlerResult {
  return httpStatus === undefined ? { status: 'failed', code } : { status: 'failed', code, httpStatus };
}

type Read = () => Promise<HikuHandlerResult>;

/** Run reads in order; the first that is not ok is the answer (never a partial report). */
async function readAll(reads: Read[]): Promise<{ ok: true; raws: unknown[] } | { ok: false; result: HikuHandlerResult }> {
  const raws: unknown[] = [];
  for (const read of reads) {
    const result = await read();
    if (result.status !== 'ok') return { ok: false, result };
    raws.push(result.raw);
  }
  return { ok: true, raws };
}

/** The job is one this user may see (an interviewer: a mapping they own), by the owner-scoped list. */
function jobVisible(raw: unknown, jobId: string): boolean {
  const jobs = (raw as { jobs?: unknown } | null)?.jobs;
  if (!Array.isArray(jobs)) return false;
  const wanted = jobId.toLowerCase();
  return jobs.slice(0, 5_000).some((j) => typeof (j as { id?: unknown })?.id === 'string' && ((j as { id: string }).id).toLowerCase() === wanted);
}

interface Built {
  kind: HikuReportKind;
  params: Record<string, unknown>;
  rows: HikuReportRow[];
  asOf: Record<string, string | null>;
  scope: { job_id: string | null; role_id: string | null };
  range: { from: string; to: string };
  sources: Array<{ source: string; path: string }>;
}

async function storeAndPost(deps: HikuReportToolDeps, built: Built, ctx: HikuToolContext): Promise<HikuHandlerResult> {
  const data: HikuReportData = { kind: built.kind, range: built.range, scope: built.scope, rows: built.rows, as_of: built.asOf };
  ctx.guard?.();
  let stored: HikuStoredReport;
  try {
    stored = await deps.reports.insertReport({ ownerId: ctx.userId, conversationId: ctx.conversationId, kind: built.kind, params: built.params, data, sources: built.sources });
  } catch {
    return failed('report_not_stored');
  }
  // The card is built from the row as stored, never from the reads in hand (R33).
  let cardPosted = false;
  try {
    ctx.guard?.();
    await deps.postCard(ctx, buildReportCard(stored), reportTitle(stored.kind, stored.data.range.from, stored.data.range.to));
    cardPosted = true;
  } catch {
    // A lost lease (R29) stops here (the guard throws again); any other failure leaves the report
    // stored without a card, and the model is told so.
    ctx.guard?.();
  }
  return { status: 'ok', raw: { report: stored, card_posted: cardPosted } };
}

function build(rows: Array<{ rows: HikuReportRow[]; asOf: string | null; source: string; path: string }>, base: Omit<Built, 'rows' | 'asOf' | 'sources'>): Built {
  const asOf: Record<string, string | null> = {};
  for (const r of rows) asOf[r.source] = r.asOf;
  return { ...base, rows: rows.flatMap((r) => r.rows), asOf, sources: rows.map((r) => ({ source: r.source, path: r.path })) };
}

/** What the model sees of a stored report: its id, kind, window and figures (the stored numbers only). */
export function shapeReport(raw: unknown): HikuShapedResult {
  const r = raw as { report?: HikuStoredReport; card_posted?: boolean } | null;
  const report = r?.report;
  if (!report) throw new Error('report_missing');
  const figures = reportFigures(report.data);
  return {
    data: { report_id: report.id, kind: report.kind, from: report.data.range.from, to: report.data.range.to, figures, card_posted: r?.card_posted === true },
    summary: { report_id: report.id, kind: report.kind, figures },
  };
}

function guardedRows<T>(fn: () => T): T | null {
  try {
    return fn();
  } catch (err) {
    if (err instanceof HikuReportSourceError) return null;
    throw err;
  }
}

export function createReportTools(deps: HikuReportToolDeps): HikuToolDefinition[] {
  const call = (route: HikuRouteSpec, params: Record<string, string>, ctx: HikuToolContext, query?: Record<string, string>): Read =>
    () => deps.routes.call(route.method, route.template, params, undefined, ctx, query);

  const short = rangeShape(REPORT_SHORT_MAX_DAYS, deps.clock);
  const long = rangeShape(REPORT_LONG_MAX_DAYS, deps.clock);

  const jobWeekInput = z.object({ job_id: uuid.optional(), from: daySchema, to: daySchema }).strict().superRefine(short.check);
  const agentInput = z.object({ role_id: uuid, from: daySchema, to: daySchema }).strict().superRefine(short.check);
  const funnelInput = z.object({ from: daySchema, to: daySchema }).strict().superRefine(long.check);
  const stakeholderInput = z.object({ job_id: uuid.optional(), from: daySchema, to: daySchema }).strict().superRefine(long.check);
  const exportInput = z.object({ report_id: uuid, format: z.enum(HIKU_REPORT_EXPORT_FORMATS) }).strict();

  async function impactAndFunnel(args: { job_id?: string; from: string; to: string }, ctx: HikuToolContext, withAssessed: boolean, kind: HikuReportKind): Promise<HikuHandlerResult> {
    const jobId = args.job_id?.toLowerCase();
    if (jobId) {
      const jobs = await call(R.ashbyJobs, {}, ctx)();
      if (jobs.status !== 'ok') return jobs;
      if (!jobVisible(jobs.raw, jobId)) return failed('not_found');
    }
    const window = { from: args.from, to: args.to };
    const reads: Read[] = [
      call(R.impactSummary, {}, ctx, jobId ? { ...window, job: jobId } : window),
      call(R.funnelSummary, {}, ctx, jobId ? { ...window, job_id: jobId } : window),
    ];
    if (withAssessed) reads.push(call(R.candidatesSummary, {}, ctx));
    const got = await readAll(reads);
    if (!got.ok) return got.result;
    const impact = guardedRows(() => impactRows(got.raws[0]));
    const funnel = guardedRows(() => funnelRows(got.raws[1]));
    const assessed = withAssessed ? guardedRows(() => assessedRows(got.raws[2])) : null;
    if (!impact || !funnel || (withAssessed && !assessed)) return failed('bad_source');
    const parts = [
      { ...impact, source: 'impact', path: R.impactSummary.template },
      { ...funnel, source: 'funnel', path: R.funnelSummary.template },
      ...(assessed ? [{ ...assessed, source: 'candidates', path: R.candidatesSummary.template }] : []),
    ];
    return storeAndPost(deps, build(parts, {
      kind, params: { from: args.from, to: args.to, job_id: jobId ?? null }, scope: { job_id: jobId ?? null, role_id: null }, range: window,
    }), ctx);
  }

  return [
    {
      name: 'report.job_week',
      class: 'read',
      roles: STAFF,
      capability: 'reports',
      description: 'Builds and saves a job report between two IST days (from and to as YYYY-MM-DD, at most 31 days, not after today): who came in and how far they got, the verdict split, and the screening funnel, for one Ashby job (job_id, the mapping id from ashby.list_mappings) or all jobs you may see. Posts the report card; returns the report id and its figures.',
      input: jobWeekInput,
      label: 'Building the job report',
      handler: (args: { job_id?: string; from: string; to: string }, ctx) => impactAndFunnel(args, ctx, false, 'job_week'),
      shaper: (raw) => shapeReport(raw),
    },
    {
      name: 'report.agent_performance',
      class: 'read',
      roles: STAFF,
      capability: 'reports',
      description: "Builds and saves one agent's screening funnel between two IST days (at most 31 days, not after today): dialled, reached, consent, scored, the verdict split and the rates. Interviewers: your own agents only. Posts the report card; returns the report id and its figures.",
      input: agentInput,
      label: 'Building the agent report',
      handler: async (args: { role_id: string; from: string; to: string }, ctx) => {
        const roleId = args.role_id.toLowerCase();
        // Ownership first: the owner-scoped agent read answers 404 for an agent that is not yours.
        const window = { from: args.from, to: args.to };
        const got = await readAll([call(R.roleGet, { id: roleId }, ctx), call(R.funnelSummary, {}, ctx, { ...window, role_id: roleId })]);
        if (!got.ok) return got.result;
        const funnel = guardedRows(() => funnelRows(got.raws[1]));
        if (!funnel) return failed('bad_source');
        return storeAndPost(deps, build([{ ...funnel, source: 'funnel', path: R.funnelSummary.template }], {
          kind: 'agent_performance', params: { from: args.from, to: args.to, role_id: roleId }, scope: { job_id: null, role_id: roleId }, range: window,
        }), ctx);
      },
      shaper: (raw) => shapeReport(raw),
    },
    {
      name: 'report.funnel',
      class: 'read',
      roles: STAFF,
      capability: 'reports',
      description: 'Builds and saves the screening funnel between two IST days (at most 92 days, not after today): resumes, dialled, reached, consent, answered, scored, the verdict split, call attempts and the rates. Posts the report card; returns the report id and its figures.',
      input: funnelInput,
      label: 'Building the funnel report',
      handler: async (args: { from: string; to: string }, ctx) => {
        const window = { from: args.from, to: args.to };
        const got = await readAll([call(R.funnelSummary, {}, ctx, window)]);
        if (!got.ok) return got.result;
        const funnel = guardedRows(() => funnelRows(got.raws[0]));
        if (!funnel) return failed('bad_source');
        return storeAndPost(deps, build([{ ...funnel, source: 'funnel', path: R.funnelSummary.template }], {
          kind: 'funnel', params: window, scope: { job_id: null, role_id: null }, range: window,
        }), ctx);
      },
      shaper: (raw) => shapeReport(raw),
    },
    {
      name: 'report.stakeholder_summary',
      class: 'read',
      roles: STAFF,
      capability: 'reports',
      description: 'Builds and saves a stakeholder summary between two IST days (at most 92 days, not after today), for one Ashby job (job_id) or all you may see: the pipeline, the verdict split, the screening funnel and the all-time screening results. Exportable as CSV or a print view. Posts the report card; returns the report id and its figures.',
      input: stakeholderInput,
      label: 'Building the stakeholder summary',
      handler: (args: { job_id?: string; from: string; to: string }, ctx) => impactAndFunnel(args, ctx, true, 'stakeholder_summary'),
      shaper: (raw) => shapeReport(raw),
    },
    {
      name: 'report.export',
      class: 'read',
      roles: STAFF,
      capability: 'reports',
      description: 'Checks that a report built in this chat (its report_id) can be exported as csv or print. The user downloads it with the buttons on the report card; nothing is sent anywhere. A report from another chat or another person is not_found.',
      input: exportInput,
      label: 'Checking the report export',
      handler: async (args: { report_id: string; format: string }, ctx) => {
        let report: HikuStoredReport | null;
        try {
          report = await deps.reports.getReport(args.report_id.toLowerCase());
        } catch {
          return failed('report_unavailable');
        }
        // Only a report of THIS chat (so one the model was shown), owned by this user.
        if (!report || report.ownerId !== ctx.userId || report.conversationId !== ctx.conversationId) return failed('not_found');
        return { status: 'ok', raw: { report_id: report.id, kind: report.kind, format: args.format } };
      },
      shaper: (raw) => {
        const r = raw as { report_id: string; kind: string; format: string };
        return { data: { report_id: r.report_id, kind: r.kind, format: r.format, ready: true } };
      },
    },
  ];
}
