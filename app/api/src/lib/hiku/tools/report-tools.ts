/**
 * Ask Hiku: the report tools of slice S7 (design 2.7 and 6; rulings R33, R42, R48, R51, R54, R60).
 *
 *   report.job_week             impact (IST days) + funnel (UTC days) for one job, at most 31 days
 *   report.agent_performance    the funnel (UTC days) of one agent, at most 31 days
 *   report.funnel               the funnel (UTC days) for one agent or one job, at most 92 days
 *   report.stakeholder_summary  impact + funnel for one job, at most 92 days; unscoped (admin) adds the
 *                               all-time screening results of every job the admin can see
 *   report.export               checks a report of THIS chat can be exported as csv or print
 *
 * All interviewer and admin, class `read` (nothing in the product changes; a report is a row of
 * Hiku's own), on the `reports` capability (HIKU_REPORTS_ENABLED, default off): with it off the tools
 * are in the catalogue (the same bytes for everyone, R20) but never enabled for the model, and a call
 * is refused `switched_off` before any request.
 *
 * SCOPE (R60, review F3). The impact aggregates and the unfiltered funnel totals are company-wide for
 * every interviewer, so an interviewer's report is ALWAYS scoped to a job or an agent they own; an
 * unscoped report is admin-only (`scope_required`, with the fixed notice). Ownership is checked FIRST
 * through an owner-scoped route (the funnel route itself takes any role id, a known gap): an agent
 * through GET /api/roles/:id (404 for another owner's agent), a job through GET
 * /api/candidates/ashby-jobs (an interviewer sees only the mappings they own). A job-scoped report
 * has no all-jobs figure (review F2). Any failed read fails the whole report (never a partial one),
 * and a source that says it applied another filter than the one asked is a failure too.
 *
 * LIMITS (review S2): at most one report call per turn (the turn's memo, repair step included; a
 * second is `already_reported` with the first report's id) and at most 20 stored reports per user per
 * IST day (`daily_report_limit`, fixed notice).
 *
 * Dates: from <= to, real calendar days, `to` no later than today (IST), and the span capped. The
 * report is stored (`hiku_reports`, owner and chat), its card posted from the STORED row (R33), and
 * the model is given only the stored figures, block by block with each block's clock (R48, R60).
 */

import { z } from 'zod';
import type { HikuRouteClient, HikuRouteSpec } from '../route-client.js';
import { HIKU_READ_ROUTES, UUID_PARAM_RE } from '../route-client.js';
import type { HikuReportStore } from '../report-store.js';
import { HIKU_REPORT_BLOCKS, HIKU_REPORT_TEXT, reportTitle, type HikuReportKind } from '../report-messages.js';
import {
  assessedBlock,
  buildReportCard,
  funnelBlock,
  HIKU_REPORT_EXPORT_FORMATS,
  HikuReportSourceError,
  impactBlock,
  istDayStartMs,
  istToday,
  type HikuReportBlock,
  type HikuReportData,
  type HikuStoredReport,
} from '../reports.js';
import type { HikuHandlerResult, HikuShapedResult, HikuToolContext, HikuToolDefinition } from './registry.js';
import { daySchema, spanDays } from './monitor-tools.js';
import { cleanText } from './shapers.js';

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
/** Stored reports one user may build per IST day (review S2). */
export const HIKU_REPORTS_PER_DAY = 20;
/** The turn-memo key of the one report call a turn may make (review S2). */
export const REPORT_MEMO_KEY = 'report:built';

export interface HikuReportToolDeps {
  routes: Pick<HikuRouteClient, 'call'>;
  reports: Pick<HikuReportStore, 'insertReport' | 'getReport' | 'countReportsSince'>;
  /** Post a server-built card (and its fixed body) in the turn's chat; throws when it cannot. */
  postCard: (ctx: HikuToolContext, card: Record<string, unknown>, body: string) => Promise<void>;
  clock: () => number;
  /** The turn's memo (the route client's per-turn session); null outside a turn on this machine. */
  turnMemo?: (ctx: HikuToolContext) => Map<string, unknown> | null;
}

const STAFF = ['admin', 'interviewer'] as const;
const R = HIKU_REPORT_ROUTES;
const uuid = z.string().length(36).regex(UUID_PARAM_RE);

/** A window of IST days: real days, from <= to, at most `maxDays`, `to` not after today (IST). */
function rangeCheck(maxDays: number, clock: () => number) {
  return (v: { from: string; to: string }, ctx: z.RefinementCtx) => {
    if (v.from > v.to) ctx.addIssue({ code: 'custom', path: ['from'], message: 'from must not be after to' });
    else if (spanDays(v.from, v.to) > maxDays) ctx.addIssue({ code: 'custom', path: ['to'], message: `at most ${maxDays} days` });
    if (v.to > istToday(clock())) ctx.addIssue({ code: 'custom', path: ['to'], message: 'to must not be after today (IST)' });
  };
}

function failed(code: string, detail?: Record<string, string | number | boolean | null>): HikuHandlerResult {
  return detail ? { status: 'failed', code, detail } : { status: 'failed', code };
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

/** The job, if this user may see it (an interviewer: a mapping they own), from the owner-scoped list. */
function visibleJob(raw: unknown, jobId: string): Record<string, unknown> | null {
  const jobs = (raw as { jobs?: unknown } | null)?.jobs;
  if (!Array.isArray(jobs)) return null;
  const wanted = jobId.toLowerCase();
  const found = jobs.slice(0, 5_000).find((j) => {
    const id = (j as { id?: unknown } | null)?.id;
    return typeof id === 'string' && id.length === 36 && id.toLowerCase() === wanted;
  });
  return found && typeof found === 'object' ? (found as Record<string, unknown>) : null;
}

/** Cap on a stored scope title (a job's or agent's name), like other short titles. */
export const REPORT_SCOPE_TITLE_MAX = 120;

/**
 * The name of the job or agent as the SERVER read it in the ownership check, cleaned (control
 * characters out, addresses and long digit runs redacted) and capped. Text other people wrote: it is
 * stored in the report's `params` (never in `data`, the grounding source) and shown on the card, CSV
 * and print view only; the model never gets it (R54).
 */
function scopeTitle(value: unknown): string | null {
  return cleanText(value, REPORT_SCOPE_TITLE_MAX);
}

async function tell(ctx: HikuToolContext, text: string): Promise<void> {
  try {
    await ctx.notice?.(text);
  } catch {
    // the refusal still reaches the model as its code
  }
}

interface Built {
  kind: HikuReportKind;
  params: Record<string, unknown>;
  blocks: Array<{ block: HikuReportBlock; path: string }>;
  scope: { job_id: string | null; role_id: string | null };
  range: { from: string; to: string };
}

/**
 * The figures as the card shows them (run-5 finding A1): each block's heading, clock and as-of line,
 * and its rows under the card's OWN labels with the card's OWN values (a rate as "64.6% (31 of 48)",
 * a count or score as a number, a missing figure as the fixed text). No internal key and no raw ratio
 * reaches the model, so it can only repeat what the user sees; the numbers guard still grounds every
 * figure (the numerals inside "64.6% (31 of 48)" are harvested as before).
 */
export function reportModelBlocks(report: Pick<HikuStoredReport, 'id' | 'kind' | 'data'> & { params?: unknown }): Array<Record<string, unknown>> {
  const card = buildReportCard(report) as { blocks: Array<{ heading: string; as_of: string; rows: Array<{ label: string; value: number | string }> }> };
  // The card's blocks are the stored blocks (at most 3) that have a heading, in order: the same filter here gives each its clock.
  const shown = (Array.isArray(report.data.blocks) ? report.data.blocks : []).slice(0, 3).filter((b) => Object.prototype.hasOwnProperty.call(HIKU_REPORT_BLOCKS, b.source));
  return card.blocks.map((block, i) => {
    const figures: Record<string, number | string> = {};
    for (const row of block.rows) figures[row.label] = row.value;
    return { heading: block.heading, clock: shown[i]?.clock ?? null, as_of: block.as_of, figures };
  });
}

/** What the model sees of a stored report: id, kind, window, scope and the card's figures by block and clock. */
export function shapeReport(raw: unknown): HikuShapedResult {
  const r = raw as { report?: HikuStoredReport; card_posted?: boolean } | null;
  const report = r?.report;
  if (!report) throw new Error('report_missing');
  const blocks = reportModelBlocks(report);
  return {
    data: {
      report_id: report.id, kind: report.kind, from: report.data.range.from, to: report.data.range.to,
      scope: { job_id: report.data.scope.job_id, role_id: report.data.scope.role_id },
      blocks, card_posted: r?.card_posted === true,
    },
    summary: { report_id: report.id, kind: report.kind, blocks },
  };
}

function guarded<T>(fn: () => T): T | null {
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

  const short = rangeCheck(REPORT_SHORT_MAX_DAYS, deps.clock);
  const long = rangeCheck(REPORT_LONG_MAX_DAYS, deps.clock);

  const jobWeekInput = z.object({ job_id: uuid.optional(), from: daySchema, to: daySchema }).strict().superRefine(short);
  const agentInput = z.object({ role_id: uuid, from: daySchema, to: daySchema }).strict().superRefine(short);
  const funnelInput = z
    .object({ role_id: uuid.optional(), job_id: uuid.optional(), from: daySchema, to: daySchema })
    .strict()
    .superRefine((v, ctx) => {
      if (v.role_id && v.job_id) ctx.addIssue({ code: 'custom', path: ['job_id'], message: 'role_id or job_id, not both' });
      long(v, ctx);
    });
  const stakeholderInput = z.object({ job_id: uuid.optional(), from: daySchema, to: daySchema }).strict().superRefine(long);
  const exportInput = z.object({ report_id: uuid, format: z.enum(HIKU_REPORT_EXPORT_FORMATS) }).strict();

  /**
   * The checks every report call passes before any read: one per turn, the interviewer's scope, and
   * the daily cap. Null when it may go ahead (the call is then counted for this turn).
   */
  async function admit(ctx: HikuToolContext, scoped: boolean): Promise<HikuHandlerResult | null> {
    const memo = deps.turnMemo?.(ctx) ?? new Map<string, unknown>();
    if (memo.has(REPORT_MEMO_KEY)) {
      const first = memo.get(REPORT_MEMO_KEY);
      return failed('already_reported', typeof first === 'string' ? { report_id: first } : undefined);
    }
    memo.set(REPORT_MEMO_KEY, null);
    if (!scoped && ctx.role !== 'admin') {
      await tell(ctx, HIKU_REPORT_TEXT.scopeRequired);
      return failed('scope_required');
    }
    let today: number;
    try {
      today = await deps.reports.countReportsSince(ctx.userId, new Date(istDayStartMs(deps.clock())).toISOString());
    } catch {
      return failed('report_unavailable');
    }
    if (!Number.isFinite(today) || today >= HIKU_REPORTS_PER_DAY) {
      await tell(ctx, HIKU_REPORT_TEXT.dailyLimit);
      return failed('daily_report_limit');
    }
    return null;
  }

  async function storeAndPost(built: Built, ctx: HikuToolContext): Promise<HikuHandlerResult> {
    const data: HikuReportData = { kind: built.kind, range: built.range, scope: built.scope, blocks: built.blocks.map((b) => b.block) };
    ctx.guard?.();
    let stored: HikuStoredReport;
    try {
      stored = await deps.reports.insertReport({
        ownerId: ctx.userId, conversationId: ctx.conversationId, kind: built.kind, params: built.params, data,
        sources: built.blocks.map((b) => ({ source: b.block.source, clock: b.block.clock, path: b.path })),
      });
    } catch {
      return failed('report_not_stored');
    }
    deps.turnMemo?.(ctx)?.set(REPORT_MEMO_KEY, stored.id);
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

  /**
   * The job, when given, must be one the user may see (checked first, before any summary read). Its
   * name, as that read gave it, becomes the report's scope title.
   */
  async function ownJob(jobId: string | undefined, ctx: HikuToolContext): Promise<{ refused: HikuHandlerResult } | { title: string | null }> {
    if (!jobId) return { title: null };
    const jobs = await call(R.ashbyJobs, {}, ctx)();
    if (jobs.status !== 'ok') return { refused: jobs };
    const job = visibleJob(jobs.raw, jobId);
    return job ? { title: scopeTitle(job.name) } : { refused: failed('not_found') };
  }

  async function impactAndFunnel(args: { job_id?: string; from: string; to: string }, ctx: HikuToolContext, kind: HikuReportKind): Promise<HikuHandlerResult> {
    const jobId = args.job_id?.toLowerCase();
    const refused = await admit(ctx, Boolean(jobId));
    if (refused) return refused;
    const owned = await ownJob(jobId, ctx);
    if ('refused' in owned) return owned.refused;
    const window = { from: args.from, to: args.to };
    // All-jobs figures only in an unscoped (admin) stakeholder summary (review F2).
    const withAssessed = kind === 'stakeholder_summary' && !jobId;
    const reads: Read[] = [
      call(R.impactSummary, {}, ctx, jobId ? { ...window, job: jobId } : window),
      call(R.funnelSummary, {}, ctx, jobId ? { ...window, job_id: jobId } : window),
    ];
    if (withAssessed) reads.push(call(R.candidatesSummary, {}, ctx));
    const got = await readAll(reads);
    if (!got.ok) return got.result;
    const impact = guarded(() => impactBlock(got.raws[0], { job: jobId ?? null }));
    const funnel = guarded(() => funnelBlock(got.raws[1], { job_id: jobId ?? null }));
    const assessed = withAssessed ? guarded(() => assessedBlock(got.raws[2])) : null;
    if (!impact || !funnel || (withAssessed && !assessed)) return failed('bad_source');
    return storeAndPost({
      kind,
      params: { from: args.from, to: args.to, job_id: jobId ?? null, scope_title: owned.title },
      scope: { job_id: jobId ?? null, role_id: null },
      range: window,
      blocks: [
        { block: impact, path: R.impactSummary.template },
        { block: funnel, path: R.funnelSummary.template },
        ...(assessed ? [{ block: assessed, path: R.candidatesSummary.template }] : []),
      ],
    }, ctx);
  }

  async function funnelOnly(args: { role_id?: string; job_id?: string; from: string; to: string }, ctx: HikuToolContext, kind: HikuReportKind): Promise<HikuHandlerResult> {
    const roleId = args.role_id?.toLowerCase();
    const jobId = args.job_id?.toLowerCase();
    const refused = await admit(ctx, Boolean(roleId || jobId));
    if (refused) return refused;
    const window = { from: args.from, to: args.to };
    const reads: Read[] = [];
    // Ownership first: the owner-scoped agent read answers 404 for an agent that is not yours.
    if (roleId) reads.push(call(R.roleGet, { id: roleId }, ctx));
    const owned = await ownJob(jobId, ctx);
    if ('refused' in owned) return owned.refused;
    const query = roleId ? { ...window, role_id: roleId } : jobId ? { ...window, job_id: jobId } : window;
    reads.push(call(R.funnelSummary, {}, ctx, query));
    const got = await readAll(reads);
    if (!got.ok) return got.result;
    const funnel = guarded(() => funnelBlock(got.raws[got.raws.length - 1], { role_id: roleId ?? null, job_id: jobId ?? null }));
    if (!funnel) return failed('bad_source');
    // The agent's title as its owner-scoped read gave it, else the job's.
    const title = roleId ? scopeTitle((got.raws[0] as { title?: unknown } | null)?.title) : owned.title;
    return storeAndPost({
      kind,
      params: { from: args.from, to: args.to, role_id: roleId ?? null, job_id: jobId ?? null, scope_title: title },
      scope: { job_id: jobId ?? null, role_id: roleId ?? null },
      range: window,
      blocks: [{ block: funnel, path: R.funnelSummary.template }],
    }, ctx);
  }

  const CLOCKS = 'COHORTS, not activity: every figure follows the candidates who entered HIKU (funnel) or came in (pipeline) between from and to, however much later they were called or scored, so these reports never answer "how many were scored today" (that needs the day of scoring, which they do not have). Each block of figures names its clock: pipeline and verdict figures count IST days, funnel figures count UTC days. Pipeline verdict counts leave out candidates whose result is blocked from use; funnel verdict counts include them, so the two can differ. Never combine or divide figures from different blocks, and never describe a funnel day as an IST day.';
  const LIMITS = 'At most one report per reply (already_reported gives the first id) and 20 a day. The card shows every figure: your reply gives at most three short points that matter, in the card\'s own labels and values, never the whole table.';

  return [
    {
      name: 'report.job_week',
      class: 'read',
      roles: STAFF,
      capability: 'reports',
      description: `Builds and saves a job report between two IST days (from and to as YYYY-MM-DD, at most 31 days, not after today): who came in and how far they got, the verdict split, and the screening funnel, for one Ashby job (job_id, the mapping id from ashby.list_mappings). Interviewers must name one of their own jobs; only admins may leave job_id out for all jobs (scope_required otherwise; the user has been told). ${CLOCKS} ${LIMITS} Posts the report card; returns the report id and its figures.`,
      input: jobWeekInput,
      label: 'Building the job report',
      handler: (args: { job_id?: string; from: string; to: string }, ctx) => impactAndFunnel(args, ctx, 'job_week'),
      shaper: (raw) => shapeReport(raw),
    },
    {
      name: 'report.agent_performance',
      class: 'read',
      roles: STAFF,
      capability: 'reports',
      description: `Builds and saves one agent's screening funnel for the candidates who ENTERED HIKU between two IST days (at most 31 days, not after today): how many of them were dialled, reached, gave consent, were scored, the verdict split and the rates. Interviewers: your own agents only. ${CLOCKS} ${LIMITS} Posts the report card; returns the report id and its figures.`,
      input: agentInput,
      label: 'Building the agent report',
      handler: (args: { role_id: string; from: string; to: string }, ctx) => funnelOnly(args, ctx, 'agent_performance'),
      shaper: (raw) => shapeReport(raw),
    },
    {
      name: 'report.funnel',
      class: 'read',
      roles: STAFF,
      capability: 'reports',
      description: `Builds and saves the screening funnel between two IST days (at most 92 days, not after today) for one agent (role_id) or one Ashby job (job_id): resumes, dialled, reached, consent, answered, scored, the verdict split, call attempts and the rates. Interviewers must name their own agent or job; only admins may leave both out for all jobs (scope_required otherwise; the user has been told). ${CLOCKS} ${LIMITS} Posts the report card; returns the report id and its figures.`,
      input: funnelInput,
      label: 'Building the funnel report',
      handler: (args: { role_id?: string; job_id?: string; from: string; to: string }, ctx) => funnelOnly(args, ctx, 'funnel'),
      shaper: (raw) => shapeReport(raw),
    },
    {
      name: 'report.stakeholder_summary',
      class: 'read',
      roles: STAFF,
      capability: 'reports',
      description: `Builds and saves a stakeholder summary between two IST days (at most 92 days, not after today) for one Ashby job (job_id): the pipeline, the verdict split and the screening funnel. Interviewers must name one of their own jobs; only admins may leave job_id out, and then it also has the all-time screening results of every job they can see (scope_required otherwise; the user has been told). Exportable as CSV or a print view. ${CLOCKS} ${LIMITS} Posts the report card; returns the report id and its figures.`,
      input: stakeholderInput,
      label: 'Building the stakeholder summary',
      handler: (args: { job_id?: string; from: string; to: string }, ctx) => impactAndFunnel(args, ctx, 'stakeholder_summary'),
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
