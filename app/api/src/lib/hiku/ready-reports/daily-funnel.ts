/**
 * Ask Hiku: the ready-made report `report.daily_funnel`, the end-of-day funnel of ONE IST day.
 *
 *   Imported -> Dialled -> Connected -> Scored, the AI recommendation of those scored, the talent team's
 *   decision on them, and the open TA backlog; for all jobs (admin), one Ashby job or one agent.
 *
 * Every term is defined ONCE, here, and stated in the card's footnotes. Unique candidates, never events.
 *
 *   Imported   Ashby applications imported on the IST day (applications.imported_on_ist), distinct
 *              candidates; public-booking sign-ups (intake_type r1_public_booking) are not screening intake.
 *   Dialled    candidates with at least one phone attempt that IST day (phone_attempts.dialled_on_ist).
 *   Connected  candidates where a PERSON answered at least one call that day: the attempt has answered_at
 *              and an outcome that came from a person (completed, disconnected, declined, wrong_number,
 *              opt_out, abandoned_pre_disclosure, consent_failed, callback_deferred). Voicemail, no answer,
 *              busy, provider_error, cancelled and window_closed never count; voicemail on one call and a
 *              person on another counts (distinct candidates over the day's attempts).
 *   Scored     the Candidates list's own rule, GET /api/candidates/scored: a candidate is scored on day D
 *              when their LATEST phone scorecard was made on IST day D (a re-scored candidate counts once,
 *              on the newest score). Its counts also give the AI recommendation: Select (advance),
 *              Borderline (hold), Reject, and "No verdict" (a scorecard with none, or withheld under an
 *              open appeal). A verdict is never invented.
 *   TA select / TA rejected / TA pending   the product's own TA rule (migration 0198, candidate_ta_decisions,
 *              read through the Candidates list's `ta` filter): rejected = the application is archived in
 *              Ashby at any stage; accepted = hired, or active past the job's Hello Christy stage; pending =
 *              anything else tracked. The data records the CURRENT Ashby state but not the day a decision
 *              was made, so TA select and TA rejected are the decision NOW for the candidates scored on the
 *              day (not "decisions made that day"); TA pending is every scored candidate with no decision
 *              yet, all days, as of the read (the open backlog). Written into the card's footnote.
 *   TA select by stage   the two stage groups of the Candidates page (Advanced: past Hello Christy and
 *              before Reference check; Hired: Reference check or later, or hired), plus "other stages" so
 *              the lines add up to TA select. Per-stage names need Ashby's stage catalogue, which no hiku_read
 *              view carries: not available.
 *
 * The three database counts are fixed STRUCTURED specs (the same compiler, SQL check, database role and
 * views as db.query); the rest are the Candidates list's own routes, with the user's own token. A figure
 * that cannot be read is null and shown as not available, never estimated.
 */

import { z } from 'zod';
import type { HikuQuerySpec } from '../reads/query.js';
import { HIKU_READ_ROUTES, UUID_PARAM_RE } from '../route-client.js';
import { istToday } from '../reports.js';
import { HIKU_CANDIDATE_ROUTES } from '../tools/candidate-tools.js';
import { daySchema } from '../tools/monitor-tools.js';
import { mArr, mCount, mObj, mUuid } from '../tools/monitor-shapers.js';
import { JOB_NAME_MAX, matchJobs } from '../tools/pipeline-tools.js';
import type { HikuHandlerResult } from '../tools/registry.js';
import { cleanText } from '../tools/shapers.js';
import { buildTableReportCard, type TableCell, type TableReportTable } from './card.js';
import type { HikuReadyReport, HikuReadyReportEnv, HikuReadyReportOutcome } from './types.js';

const uuid = z.string().length(36).regex(UUID_PARAM_RE);

const input = z
  .object({
    day: daySchema.optional(),
    job_id: uuid.optional(),
    job_name: z.string().trim().min(2).max(JOB_NAME_MAX).refine((v) => !v.includes('\u0000'), 'no NUL').optional(),
    agent_id: uuid.optional(),
  })
  .strict()
  .refine((v) => [v.job_id, v.job_name, v.agent_id].filter((x) => x !== undefined).length <= 1, { message: 'at most one of job_id, job_name and agent_id' });

type Args = z.infer<typeof input>;

/** Outcomes that mean a person answered (see the header). */
export const PERSON_OUTCOMES = ['completed', 'disconnected', 'declined', 'wrong_number', 'opt_out', 'abandoned_pre_disclosure', 'consent_failed', 'callback_deferred'] as const;

type Scope = { kind: 'all' } | { kind: 'job'; id: string } | { kind: 'agent'; id: string };
const SCOPE_WORDS = { all: 'all jobs', job: 'one job', agent: 'one agent' } as const;

/** Imported: distinct candidates with an Ashby application imported on the IST day. */
export function importedSpec(day: string, scope: Scope): HikuQuerySpec {
  return {
    from: 'applications',
    ...(scope.kind === 'agent' ? { join: [{ view: 'candidates' }] } : {}),
    select: [{ agg: 'count_distinct', column: 'applications.candidate_id' }],
    where: [
      { column: 'imported_on_ist', op: 'eq', value: day },
      ...(scope.kind === 'job' ? [{ column: 'applications.job_mapping_id', op: 'eq' as const, value: scope.id }] : []),
      ...(scope.kind === 'agent' ? [{ column: 'candidates.role_id', op: 'eq' as const, value: scope.id }] : []),
    ],
    // A public-booking sign-up is not screening intake (a null intake type is kept).
    any_of: [{ column: 'applications.intake_type', op: 'is_null' }, { column: 'applications.intake_type', op: 'ne', value: 'r1_public_booking' }],
  };
}

/** Dialled (every attempt of the IST day) or Connected (a person answered): distinct candidates. */
export function phoneSpec(day: string, scope: Scope, connected: boolean): HikuQuerySpec {
  return {
    from: 'phone_attempts',
    join: [{ view: 'phone_engagements' }, ...(scope.kind === 'job' ? [{ view: 'applications' }] : [])],
    select: [{ agg: 'count_distinct', column: 'phone_engagements.candidate_id' }],
    where: [
      { column: 'dialled_on_ist', op: 'eq', value: day },
      ...(connected
        ? [{ column: 'answered_at', op: 'not_null' as const }, { column: 'outcome_class', op: 'in' as const, value: [...PERSON_OUTCOMES] }]
        : []),
      ...(scope.kind === 'job' ? [{ column: 'applications.job_mapping_id', op: 'eq' as const, value: scope.id }] : []),
      ...(scope.kind === 'agent' ? [{ column: 'phone_engagements.role_id', op: 'eq' as const, value: scope.id }] : []),
    ],
  };
}

/** The three database specs of a day and scope, by figure name (also what the review pastes and runs read-only). */
export function dailyFunnelSpecs(day: string, scope: Scope): Record<'imported' | 'dialled' | 'connected', HikuQuerySpec> {
  return { imported: importedSpec(day, scope), dialled: phoneSpec(day, scope, false), connected: phoneSpec(day, scope, true) };
}

/** The first number of the first row (a count may arrive as a number or as digits). */
function firstCount(rows: Array<Record<string, unknown>>): number | null {
  const row = rows[0];
  if (!row) return null;
  for (const v of Object.values(row)) {
    if (typeof v === 'number' && Number.isInteger(v) && v >= 0) return v;
    if (typeof v === 'string' && /^\d{1,12}$/.test(v)) return Number(v);
  }
  return null;
}

/** A whole-number share, null with no base or no figure. */
export function sharePercent(n: number | null, base: number | null): number | null {
  if (n === null || base === null || base <= 0) return null;
  return Math.round((100 * n) / base);
}

const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
const WEEKDAYS = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'];

function dayLabel(day: string): string {
  const d = new Date(`${day}T00:00:00.000Z`);
  return `${WEEKDAYS[d.getUTCDay()]} ${d.getUTCDate()} ${MONTHS[d.getUTCMonth()]} ${d.getUTCFullYear()}`;
}

function readAtLabel(nowMs: number): string {
  const d = new Date(nowMs + 330 * 60 * 1000);
  const hh = String(d.getUTCHours()).padStart(2, '0');
  const mm = String(d.getUTCMinutes()).padStart(2, '0');
  return `${d.getUTCDate()} ${MONTHS[d.getUTCMonth()]} ${d.getUTCFullYear()}, ${hh}:${mm} IST`;
}

/** A route result that must stop the whole turn (not a figure that is merely unreadable). */
function stops(result: HikuHandlerResult): boolean {
  if (result.status === 'rate_limited') return true;
  return result.status === 'failed' && (result.code === 'loopback_limit' || result.code === 'turn_stopped' || result.code === 'no_session');
}

const STAFF_JOB = HIKU_CANDIDATE_ROUTES.ashbyJobs;

function jobTitleOf(raw: unknown, id: string): string | null | undefined {
  for (const item of mArr(mObj(raw)?.jobs, 5_000)) {
    const j = mObj(item);
    if (j && mUuid(j.id) === id) return cleanText(j.name, 80);
  }
  return undefined;
}

interface Figures {
  imported: number | null;
  dialled: number | null;
  connected: number | null;
  scored: number | null;
  select: number | null;
  borderline: number | null;
  reject: number | null;
  noVerdict: number | null;
  taSelect: number | null;
  taRejected: number | null;
  taPending: number | null;
  stageAdvanced: number | null;
  stageHired: number | null;
}

const n = (v: number | null): TableCell => v;

/** The card and the model's data from the figures (pure; exported for the tests). */
export function buildDailyFunnel(args: { day: string; scopeKind: Scope['kind']; scopeLine: string; readAt: string; f: Figures }): { card: ReturnType<typeof buildTableReportCard>; data: Record<string, unknown> } {
  const { f } = args;
  const dialledShare = sharePercent(f.dialled, f.imported);
  const connectedShare = sharePercent(f.connected, f.dialled);
  const scoredShare = sharePercent(f.scored, f.connected);
  const count = { text: 'text', count: 'count', percent: 'percent' } as const;
  const tables: TableReportTable[] = [
    {
      title: 'Funnel',
      columns: [
        { label: 'Step', format: count.text, align: 'left' },
        { label: 'Candidates', format: count.count, align: 'right' },
        { label: 'Share of previous step', format: count.percent, align: 'right' },
      ],
      rows: [
        { cells: ['Imported', n(f.imported), null] },
        { cells: ['Dialled', n(f.dialled), dialledShare] },
        { cells: ['Connected', n(f.connected), connectedShare] },
        { cells: ['Scored', n(f.scored), scoredShare] },
      ],
    },
  ];

  const verdictsKnown = f.scored !== null && f.select !== null && f.borderline !== null && f.reject !== null && f.noVerdict !== null;
  tables.push({
    title: 'AI recommendation, of those scored',
    columns: [
      { label: 'Verdict', format: count.text, align: 'left' },
      { label: 'Candidates', format: count.count, align: 'right' },
      { label: 'Share of scored', format: count.percent, align: 'right' },
    ],
    rows: [
      { cells: ['Select', n(f.select), sharePercent(f.select, f.scored)] },
      { cells: ['Borderline', n(f.borderline), sharePercent(f.borderline, f.scored)] },
      { cells: ['Reject', n(f.reject), sharePercent(f.reject, f.scored)] },
      ...(f.noVerdict !== null && f.noVerdict > 0 ? [{ cells: ['No verdict', n(f.noVerdict), sharePercent(f.noVerdict, f.scored)] }] : []),
      { cells: ['Scored', n(f.scored), f.scored === null ? null : f.scored > 0 ? 100 : null], total: true as const },
    ],
  });

  tables.push({
    title: 'Talent team decision (TA)',
    columns: [
      { label: 'Measure', format: count.text, align: 'left' },
      { label: 'Candidates', format: count.count, align: 'right' },
    ],
    rows: [
      { cells: ['TA select, of those scored on the day', n(f.taSelect)] },
      { cells: ['TA rejected, of those scored on the day', n(f.taRejected)] },
      { cells: ['TA pending, open backlog of all days', n(f.taPending)] },
    ],
  });

  const stageKnown = f.taSelect !== null && f.stageAdvanced !== null && f.stageHired !== null;
  const stageOther = stageKnown ? f.taSelect! - f.stageAdvanced! - f.stageHired! : null;
  const stageOtherOk = stageOther !== null && stageOther >= 0;
  if (stageKnown && stageOtherOk) {
    tables.push({
      title: 'TA select by current stage group',
      columns: [
        { label: 'Stage group', format: count.text, align: 'left' },
        { label: 'Candidates', format: count.count, align: 'right' },
      ],
      rows: [
        { cells: ['Advanced (past Hello Christy, before Reference check)', f.stageAdvanced] },
        { cells: ['Hired (Reference check or later)', f.stageHired] },
        ...(stageOther! > 0 ? [{ cells: ['Other stages', stageOther] }] : []),
        { cells: ['TA select', f.taSelect], total: true as const },
      ],
    });
  }

  const missing: string[] = [];
  const check = (name: string, v: number | null) => { if (v === null) missing.push(name); };
  check('imported', f.imported); check('dialled', f.dialled); check('connected', f.connected); check('scored', f.scored);
  check('ai_recommendation', verdictsKnown ? 0 : null); check('ta_select', f.taSelect); check('ta_rejected', f.taRejected); check('ta_pending', f.taPending);
  if (!(stageKnown && stageOtherOk)) missing.push('ta_select_by_stage');

  const footnotes = [
    'Unique candidates, counted by what happened on that IST day. Each step is that day\'s activity, so a share can pass 100%.',
    'Imported: Ashby applications imported that day (public booking sign-ups left out). Dialled: at least one call attempt that day. Connected: a person answered at least one call that day; voicemail, no answer, busy, rejected and failed calls do not count.',
    'Scored: the candidate\'s latest phone scorecard was made that day (a re-scored candidate counts once, on the newest score). No verdict: a scorecard without one, or withheld under an open appeal.',
    'TA select and TA rejected: what the talent team has done in Ashby so far for the candidates scored that day (HIKU keeps the current Ashby state, not the day of a decision). Rejected is archived at any stage; select is hired or moved past the Hello Christy stage. TA pending: every scored candidate with no decision yet, all days.',
    'Stage groups are the Candidates page groups; stage names are not available here.',
    ...(missing.length > 0 ? ['n/a: could not be read just now.'] : []),
  ];

  const card = buildTableReportCard({
    report: 'daily_funnel',
    title: `Daily funnel, ${dayLabel(args.day)}`,
    covers: `${dayLabel(args.day)} (IST day) · ${args.scopeLine} · read ${args.readAt}`,
    model_note: `${dayLabel(args.day)} (IST day), ${SCOPE_WORDS[args.scopeKind]}, read ${args.readAt}`,
    tables,
    footnotes,
  });

  const data: Record<string, unknown> = {
    report: 'daily_funnel',
    day: args.day,
    day_is: 'an IST calendar day; every figure is unique candidates',
    scope: SCOPE_WORDS[args.scopeKind],
    read_at_ist: args.readAt,
    imported: f.imported,
    dialled: f.dialled,
    dialled_share_of_imported_percent: dialledShare,
    connected: f.connected,
    connected_share_of_dialled_percent: connectedShare,
    scored: f.scored,
    scored_share_of_connected_percent: scoredShare,
    ai_recommendation_of_scored: {
      select: f.select,
      borderline: f.borderline,
      reject: f.reject,
      no_verdict: f.noVerdict,
      select_share_of_scored_percent: sharePercent(f.select, f.scored),
      borderline_share_of_scored_percent: sharePercent(f.borderline, f.scored),
      reject_share_of_scored_percent: sharePercent(f.reject, f.scored),
      no_verdict_share_of_scored_percent: sharePercent(f.noVerdict, f.scored),
    },
    ta_decision: {
      ta_select_of_scored_on_the_day: f.taSelect,
      ta_rejected_of_scored_on_the_day: f.taRejected,
      ta_pending_open_backlog_all_days: f.taPending,
      ta_select_advanced: f.stageAdvanced,
      ta_select_hired: f.stageHired,
      ta_select_other_stages: stageKnown && stageOtherOk ? stageOther : null,
    },
    ...(missing.length > 0 ? { not_available: missing } : {}),
    meaning: 'a share can pass 100% (each step is that day\'s activity); TA select and TA rejected are the talent team\'s decision NOW for the candidates scored that day, not decisions made that day (HIKU does not record that day); TA pending is the open backlog of all days',
  };
  return { card, data };
}

async function runDailyFunnel(args: Args, env: HikuReadyReportEnv): Promise<HikuReadyReportOutcome> {
  const today = istToday(env.now);
  const day = args.day ?? today;
  if (day > today) return { status: 'failed', code: 'day_after_today', detail: { today } };

  // The scope, checked first (a job or agent that is not found never reaches a query).
  let scope: Scope = { kind: 'all' };
  let scopeTitle: string | null = null;
  const untrusted: Array<{ source: string; text: string }> = [];
  if (args.job_id !== undefined || args.job_name !== undefined) {
    const jobs = await env.route(STAFF_JOB);
    if (jobs.status !== 'ok') return stops(jobs) ? { status: 'stop', result: jobs } : { status: 'failed', code: 'jobs_unavailable' };
    let jobId = args.job_id?.toLowerCase();
    if (jobId === undefined) {
      const matches = matchJobs(jobs.raw, args.job_name as string);
      if (matches.length !== 1 || matches[0].near) {
        return {
          status: 'unresolved',
          data: {
            job_resolved: false,
            matches,
            next: matches.length === 0
              ? 'no job you can see shares a word with that name: say so, and ask which job they mean'
              : 'several jobs match, or only near ones: offer them as choices, or call again with the job_id of the one the user clearly meant',
          },
        };
      }
      jobId = matches[0].job_id;
    }
    const title = jobTitleOf(jobs.raw, jobId);
    if (title === undefined) return { status: 'failed', code: 'not_found' };
    scope = { kind: 'job', id: jobId };
    scopeTitle = title;
  } else if (args.agent_id !== undefined) {
    const id = args.agent_id.toLowerCase();
    const role = await env.route(HIKU_READ_ROUTES.roleGet, { params: { id } });
    if (role.status !== 'ok') return stops(role) ? { status: 'stop', result: role } : { status: 'failed', code: role.status === 'failed' && role.code === 'not_found' ? 'not_found' : 'agent_unavailable' };
    scope = { kind: 'agent', id };
    scopeTitle = cleanText(mObj(role.raw)?.title, 80);
  }
  const scopeLine = scope.kind === 'all' ? 'All jobs' : scope.kind === 'job' ? `Job: ${scopeTitle ?? 'one job'}` : `Agent: ${scopeTitle ?? 'one agent'}`;
  if (scopeTitle) untrusted.push({ source: scope.kind === 'job' ? 'ashby_job_title' : 'agent_title', text: scopeTitle });

  const f: Figures = {
    imported: null, dialled: null, connected: null, scored: null, select: null, borderline: null, reject: null, noVerdict: null,
    taSelect: null, taRejected: null, taPending: null, stageAdvanced: null, stageHired: null,
  };
  const state: { stopped: HikuHandlerResult | null } = { stopped: null };

  const specs = dailyFunnelSpecs(day, scope);
  const dbPart = async () => {
    for (const key of ['imported', 'dialled', 'connected'] as const) {
      const answer = await env.query(specs[key]);
      f[key] = answer.ok ? firstCount(answer.rows) : null;
    }
  };

  const scopeQuery: Record<string, string> = scope.kind === 'job' ? { job_id: scope.id } : scope.kind === 'agent' ? { role_id: scope.id } : {};
  const scopeBody: Record<string, string> = scope.kind === 'job' ? { job: scope.id } : scope.kind === 'agent' ? { role: scope.id } : {};
  const page = async (extra: Record<string, string>): Promise<number | null> => {
    const result = await env.route(HIKU_CANDIDATE_ROUTES.listPage, { body: { page: '1', size: '10', ...scopeBody, ...extra } });
    if (result.status !== 'ok') {
      if (stops(result)) state.stopped = result;
      return null;
    }
    const total = mObj(result.raw)?.total;
    return typeof total === 'number' && Number.isInteger(total) && total >= 0 ? total : null;
  };
  const routePart = async () => {
    const window = { scored_from: day, scored_to: day };
    const [scored, taSelect, taRejected, taPending, advanced, hired] = await Promise.all([
      env.route(HIKU_CANDIDATE_ROUTES.scored, { query: { from: day, to: day, limit: '1', ...scopeQuery } }),
      page({ ...window, ta: 'accepted' }),
      page({ ...window, ta: 'rejected' }),
      page({ ta: 'pending' }),
      page({ ...window, ta: 'accepted', group: 'advanced' }),
      page({ ...window, ta: 'accepted', group: 'hired' }),
    ]);
    if (scored.status === 'ok') {
      const c = mObj(mObj(scored.raw)?.counts);
      const total = mCount(c?.total);
      const select = mCount(c?.advance);
      const borderline = mCount(c?.hold);
      const reject = mCount(c?.reject);
      const none = mCount(c?.none);
      const withheld = mCount(c?.withheld);
      // The four parts must add up to the total: anything else is not an answer this report can trust.
      if (total !== null && select !== null && borderline !== null && reject !== null && none !== null && withheld !== null && select + borderline + reject + none + withheld === total) {
        f.scored = total; f.select = select; f.borderline = borderline; f.reject = reject; f.noVerdict = none + withheld;
      }
    } else if (stops(scored)) {
      state.stopped = scored;
    }
    f.taSelect = taSelect; f.taRejected = taRejected; f.taPending = taPending; f.stageAdvanced = advanced; f.stageHired = hired;
  };

  await Promise.all([dbPart(), routePart()]);
  if (state.stopped) return { status: 'stop', result: state.stopped };
  if (Object.values(f).every((v) => v === null)) return { status: 'failed', code: 'report_unavailable' };

  const built = buildDailyFunnel({ day, scopeKind: scope.kind, scopeLine, readAt: readAtLabel(env.now), f });
  if (!built.card) return { status: 'failed', code: 'card_invalid' };
  return { status: 'ok', card: built.card, data: built.data, ...(untrusted.length > 0 ? { untrusted } : {}) };
}

export const dailyFunnelReport: HikuReadyReport<Args> = {
  key: 'daily_funnel',
  tool: 'report.daily_funnel',
  label: 'Building the daily funnel',
  roles: ['admin'],
  input,
  description: 'THE tool for an end-of-day or one-day funnel ("today\'s funnel", "how did we do yesterday", "the funnel for <job>"): ONE call returns the whole report with every number already worked out, and the app draws its tables on the page. For one IST day (day as YYYY-MM-DD, default today in India; not after today) and, optionally, one Ashby job (job_name as the user said it, or job_id) or one agent (agent_id); without either it covers all jobs. It gives, as unique candidates: imported, dialled, connected (a person answered), scored, each with its share of the previous step; the AI recommendation of those scored (Select, Borderline, Reject, No verdict); the talent team\'s decision now (TA select, TA rejected) for those scored that day, the open TA backlog (TA pending, all days) and TA select by stage group. Do NOT retype the tables: call it first, then add what the numbers mean, what stands out and anything it does not cover (a comparison with another day or week, a breakdown by recruiter or reason, who the people are) with other tools. A job name that fits none or several jobs answers with the matches to offer instead. A figure it could not read is null and listed in not_available: say so, never fill it in.',
  run: runDailyFunnel,
};
