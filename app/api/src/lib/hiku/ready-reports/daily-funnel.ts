/**
 * Ask Hiku: the ready-made report `report.daily_funnel`, the end-of-day funnel of ONE IST day.
 *
 *   Imported -> Dialled -> Connected -> Scored, the AI recommendation of those scored, the talent team's
 *   decisions made that day (TA select by named stage, TA rejected), and the open TA backlog; for all jobs,
 *   one Ashby job or one agent.
 *
 * Every term is defined ONCE, here, and stated in the card's footnotes. Unique candidates, never events.
 *
 *   Imported   candidates added to HIKU that day (candidates.created_on_ist). Public-booking sign-ups create
 *              a shell candidate too and cannot be told apart from the candidate side: they are included.
 *              Job scope: candidates with an application of that job; agent scope: candidates.role_id.
 *   Dialled    candidates with at least one phone attempt that IST day (phone_attempts.dialled_on_ist).
 *   Connected  candidates where a PERSON answered at least one call that day: the attempt has answered_at
 *              and an outcome that came from a person (completed, disconnected, declined, wrong_number,
 *              opt_out, abandoned_pre_disclosure, consent_failed, callback_deferred). Voicemail, no answer,
 *              busy, provider_error, cancelled and window_closed never count (nor does an attempt with no
 *              outcome yet); voicemail on one call and a person on another counts.
 *   Scored     the Candidates list's own rule, GET /api/candidates/scored: a candidate is scored on day D
 *              when their LATEST phone scorecard was made on IST day D (a re-scored candidate counts once,
 *              on the newest score). Its counts also give the AI recommendation: Select (advance),
 *              Borderline (hold), Reject, and "No verdict" (a scorecard with none, or withheld under an
 *              open appeal). A verdict is never invented.
 *   TA select / TA rejected   hiku_read.ta_decisions (migration 0236), the product's 0198 rule per
 *              application: rejected = archived in Ashby at any stage; accepted = hired, or active past the
 *              job's Hello Christy stage. Made ON the day: TA select = accepted AND the current stage was
 *              entered on the IST day; TA rejected = archived on the IST day. Only candidates with an AI
 *              scorecard (has_ai_scorecard: the application the candidate's latest phone AI recommendation
 *              belongs to) are counted; the wider figure over every imported application is stated apart
 *              ("N more moved forward and M more were archived without an AI scorecard"). A person who moved
 *              again later is counted on the day of their latest move: the progress worker keeps only the
 *              current stage.
 *   TA select by stage   the same people grouped by the NAME of their current Ashby stage
 *              (hiku_read.ashby_stages), in pipeline order (position in the job's plan; all jobs: the earliest
 *              position the name holds). The lines add up to TA select ("stage not in the catalogue" holds any
 *              remainder).
 *   TA pending   every candidate with an AI scorecard and no TA decision at the read, all days (the open
 *              backlog): the Candidates list's own `ta=pending` total.
 *
 * The database counts are fixed STRUCTURED specs (the same compiler, SQL check, database role and views as
 * db.query); the rest are the Candidates list's own routes, with the user's own token. A figure that cannot be
 * read (a query refused or timed out, the 0236 views not yet applied) is null and shown as not available, never
 * estimated.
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

/** Imported: distinct candidates added to HIKU on the IST day. */
export function importedSpec(day: string, scope: Scope): HikuQuerySpec {
  return {
    from: 'candidates',
    ...(scope.kind === 'job' ? { join: [{ view: 'applications' }] } : {}),
    select: [{ agg: 'count_distinct', column: 'candidates.id' }],
    where: [
      { column: 'candidates.created_on_ist', op: 'eq', value: day },
      ...(scope.kind === 'job' ? [{ column: 'applications.job_mapping_id', op: 'eq' as const, value: scope.id }] : []),
      ...(scope.kind === 'agent' ? [{ column: 'candidates.role_id', op: 'eq' as const, value: scope.id }] : []),
    ],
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

const scopeWhere = (scope: Scope) => [
  ...(scope.kind === 'job' ? [{ column: 'ta_decisions.job_mapping_id', op: 'eq' as const, value: scope.id }] : []),
  ...(scope.kind === 'agent' ? [{ column: 'ta_decisions.role_id', op: 'eq' as const, value: scope.id }] : []),
];

/**
 * TA decisions made on the IST day, accepted and rejected, with and without an AI scorecard, in ONE read: grouped by
 * decision, scorecard flag and day, distinct candidates. The day is the asked one or null (a decision with no date on
 * record: an accepted application with no current_stage_entered_at, a rejected one with no archived_at), so those can
 * be counted once instead of vanishing from every day.
 */
export function decidedSpec(day: string, scope: Scope): HikuQuerySpec {
  return {
    from: 'ta_decisions',
    select: [
      { column: 'ta_decisions.ta_decision' },
      { column: 'ta_decisions.has_ai_scorecard' },
      { column: 'ta_decisions.decided_on_ist' },
      { agg: 'count_distinct', column: 'ta_decisions.candidate_id' },
    ],
    where: [
      { column: 'ta_decisions.ta_decision', op: 'in', value: ['accepted', 'rejected'] },
      ...scopeWhere(scope),
    ],
    any_of: [{ column: 'ta_decisions.decided_on_ist', op: 'eq', value: day }, { column: 'ta_decisions.decided_on_ist', op: 'is_null' }],
  };
}

/** TA select (with an AI scorecard, current stage entered on the day) by the NAME and position of the current stage. */
export function selectByStageSpec(day: string, scope: Scope): HikuQuerySpec {
  return {
    from: 'ta_decisions',
    join: [{ view: 'ashby_stages' }],
    select: [
      { column: 'ashby_stages.title' },
      { column: 'ashby_stages.order_in_plan' },
      { column: 'ashby_stages.milestone' },
      { agg: 'count_distinct', column: 'ta_decisions.candidate_id' },
    ],
    where: [
      { column: 'ta_decisions.decided_on_ist', op: 'eq', value: day },
      { column: 'ta_decisions.ta_decision', op: 'eq', value: 'accepted' },
      { column: 'ta_decisions.has_ai_scorecard', op: 'eq', value: true },
      ...scopeWhere(scope),
    ],
    limit: 200,
  };
}

/** The database specs of a day and scope, by figure name (also what a review pastes and runs read-only). */
export function dailyFunnelSpecs(day: string, scope: Scope): Record<'imported' | 'dialled' | 'connected' | 'decided' | 'selectByStage', HikuQuerySpec> {
  return {
    imported: importedSpec(day, scope),
    dialled: phoneSpec(day, scope, false),
    connected: phoneSpec(day, scope, true),
    decided: decidedSpec(day, scope),
    selectByStage: selectByStageSpec(day, scope),
  };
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

function asCount(v: unknown): number | null {
  if (typeof v === 'number' && Number.isInteger(v) && v >= 0) return v;
  if (typeof v === 'string' && /^\d{1,12}$/.test(v)) return Number(v);
  return null;
}

/**
 * Text from data (a stage name, a job or agent title) for a card cell: cleaned and redacted like other text others wrote,
 * and with the at sign taken out in any width (the card builder refuses it, and one stray sign must not fail a report).
 * An empty result is the neutral `fallback`.
 */
export function safeLabel(value: unknown, max: number, fallback: string): string {
  const cleaned = cleanText(typeof value === 'string' ? value.normalize('NFKC') : value, max);
  const plain = cleaned ? cleaned.replace(/[@\uFF20]/g, '').replace(/\s+/g, ' ').trim() : '';
  return plain === '' ? fallback : plain;
}

export interface DecidedCounts {
  /** Decided on the asked day, candidates with an AI scorecard. */
  card: { accepted: number; rejected: number };
  /** Decided on the asked day, the application of a candidate with no AI scorecard (the wider figure). */
  other: { accepted: number; rejected: number };
  /** Decisions with no date on record, on candidates with an AI scorecard (all days; counted in no day). */
  undated: number;
}

/**
 * The counts of a decidedSpec answer (a group with no row is 0). Null when malformed: a row of another day, another
 * decision or a flag that is not a boolean is not an answer this report can trust.
 */
export function decidedCounts(rows: Array<Record<string, unknown>>, day: string): DecidedCounts | null {
  const out: DecidedCounts = { card: { accepted: 0, rejected: 0 }, other: { accepted: 0, rejected: 0 }, undated: 0 };
  for (const r of rows) {
    const n = asCount(r.count_distinct_candidate_id);
    if (n === null || (r.ta_decision !== 'accepted' && r.ta_decision !== 'rejected') || typeof r.has_ai_scorecard !== 'boolean') return null;
    if (r.decided_on_ist === null || r.decided_on_ist === undefined) {
      if (r.has_ai_scorecard) out.undated += n;
    } else if (r.decided_on_ist === day) {
      (r.has_ai_scorecard ? out.card : out.other)[r.ta_decision] += n;
    } else {
      return null;
    }
  }
  return out;
}

export interface StageLine {
  name: string;
  candidates: number;
}

/**
 * The by-stage rows as named lines in pipeline order, or null when they do not fit the total. Rows of one
 * name (the same stage in several jobs' plans) are added together; the order is the earliest position the name
 * holds in a plan (a job's own plan: its real order), then the name. A remainder (a stage missing from the
 * catalogue) is its own last line, so the lines add up to `total`.
 */
export function stageLines(rows: Array<Record<string, unknown>>, total: number): StageLine[] | null {
  const byName = new Map<string, { candidates: number; at: number }>();
  let sum = 0;
  for (const r of rows) {
    const n = asCount(r.count_distinct_candidate_id);
    if (n === null) return null;
    const name = safeLabel(r.title, 60, 'Unnamed stage');
    const at = typeof r.order_in_plan === 'number' && Number.isFinite(r.order_in_plan) ? r.order_in_plan : 1_000_000;
    const cur = byName.get(name);
    byName.set(name, { candidates: (cur?.candidates ?? 0) + n, at: Math.min(cur?.at ?? at, at) });
    sum += n;
  }
  if (sum > total) return null;
  const lines = [...byName.entries()]
    .sort((a, b) => a[1].at - b[1].at || a[0].localeCompare(b[0]))
    .map(([name, v]) => ({ name, candidates: v.candidates }));
  if (sum < total) lines.push({ name: 'Stage not in the catalogue', candidates: total - sum });
  return lines;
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
    if (j && mUuid(j.id) === id) return safeLabel(j.name, 80, 'one job');
  }
  return undefined;
}

export interface Figures {
  imported: number | null;
  dialled: number | null;
  connected: number | null;
  scored: number | null;
  select: number | null;
  borderline: number | null;
  reject: number | null;
  noVerdict: number | null;
  /** TA select / TA rejected made on the day, candidates with an AI scorecard. */
  taSelect: number | null;
  taRejected: number | null;
  /** The same over every imported application: how many MORE had no AI scorecard (never negative). */
  taSelectNoCard: number | null;
  taRejectedNoCard: number | null;
  taPending: number | null;
  /** Decisions with no date on record (candidates with an AI scorecard, all days): in no day's figure. */
  taUndated: number | null;
  /** TA select by current stage name, in pipeline order; null when it could not be worked out. */
  stages: StageLine[] | null;
}

const n = (v: number | null): TableCell => v;

/** The card and the model's data from the figures (pure; exported for the tests). */
export function buildDailyFunnel(args: { day: string; scopeKind: Scope['kind']; scopeLine: string; readAt: string; f: Figures }): { card: ReturnType<typeof buildTableReportCard>; data: Record<string, unknown>; stageNames: string[] } {
  const { f } = args;
  const dialledShare = sharePercent(f.dialled, f.imported);
  const connectedShare = sharePercent(f.connected, f.dialled);
  const scoredShare = sharePercent(f.scored, f.connected);
  const tables: TableReportTable[] = [
    {
      title: 'Funnel',
      columns: [
        { label: 'Step', format: 'text', align: 'left' },
        { label: 'Candidates', format: 'count', align: 'right' },
        { label: 'Share of previous step', format: 'percent', align: 'right' },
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
      { label: 'Verdict', format: 'text', align: 'left' },
      { label: 'Candidates', format: 'count', align: 'right' },
      { label: 'Share of scored', format: 'percent', align: 'right' },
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
      { label: 'Measure', format: 'text', align: 'left' },
      { label: 'Candidates', format: 'count', align: 'right' },
    ],
    rows: [
      { cells: ['TA select, decided on the day', n(f.taSelect)] },
      { cells: ['TA rejected, decided on the day', n(f.taRejected)] },
      { cells: ['TA pending, open backlog of all days', n(f.taPending)] },
    ],
  });

  const stageNames: string[] = [];
  if (f.stages !== null && f.taSelect !== null) {
    for (const s of f.stages) stageNames.push(s.name);
    tables.push({
      title: 'TA select by current stage',
      columns: [
        { label: 'Stage', format: 'text', align: 'left' },
        { label: 'Candidates', format: 'count', align: 'right' },
      ],
      rows: [
        ...f.stages.map((s) => ({ cells: [s.name, s.candidates] as TableCell[] })),
        { cells: ['TA select', f.taSelect], total: true as const },
      ],
      // The stage names are text staff wrote in Ashby: the page draws them, the model's transcript prints positions only.
      labels_from_data: true,
    } as TableReportTable);
  }

  const missing: string[] = [];
  const check = (name: string, v: unknown) => { if (v === null) missing.push(name); };
  check('imported', f.imported); check('dialled', f.dialled); check('connected', f.connected); check('scored', f.scored);
  check('ai_recommendation', verdictsKnown ? 0 : null); check('ta_select', f.taSelect); check('ta_rejected', f.taRejected); check('ta_pending', f.taPending);
  check('ta_select_by_stage', f.stages);

  const extras: string[] = [];
  if ((f.taSelectNoCard ?? 0) > 0) extras.push(`${f.taSelectNoCard} more moved forward`);
  if ((f.taRejectedNoCard ?? 0) > 0) extras.push(`${f.taRejectedNoCard} more were archived`);
  const noCardNote = extras.length > 0
    ? `Not counted above: ${extras.join(' and ')} that day without an AI scorecard (the wider figure over every imported application).`
    : null;

  const undatedNote = (f.taUndated ?? 0) > 0
    ? `${f.taUndated} TA decisions have no date on record and are not counted in any day.`
    : null;

  const footnotes = [
    'Unique candidates, counted by what happened on that IST day. Each step is that day\'s activity, so a share can pass 100%.',
    'Imported: candidates added to HIKU that day (a public booking sign-up counts too). Dialled: at least one call attempt that day. Connected: a person answered at least one call that day; voicemail, no answer, busy, rejected and failed calls do not count.',
    'Scored: the candidate\'s latest phone scorecard was made that day (a re-scored candidate counts once, on the newest score). No verdict: a scorecard without one, or withheld under an open appeal.',
    'TA select: a candidate with an AI scorecard whose application is accepted in Ashby (hired, or moved past the Hello Christy stage) and whose current stage was entered that day. TA rejected: a candidate with an AI scorecard whose application was archived that day, at any stage. A person who moved again later is counted on the day of their latest move.',
    ...(noCardNote ? [noCardNote] : []),
    ...(undatedNote ? [undatedNote] : []),
    'TA pending: every candidate with an AI scorecard and no TA decision yet, all days, as of the read. Stages are the current Ashby stage, in the order of the job\'s plan (all jobs: by the earliest position a stage name holds).',
    ...(missing.length > 0 ? ['n/a: could not be read just now.'] : []),
  ];

  const card = buildTableReportCard({
    report: 'daily_funnel',
    title: `Daily funnel, ${dayLabel(args.day)}`,
    covers: `${dayLabel(args.day)} (IST day) · ${args.scopeLine} · read ${args.readAt}`,
    model_note: `${dayLabel(args.day)} (IST day), ${SCOPE_WORDS[args.scopeKind]}, read ${args.readAt}`,
    // The numbers the tables do not carry, for a later turn (counts only, never text).
    model_numbers: {
      ...(f.taSelectNoCard !== null ? { more_moved_forward_without_ai_scorecard: f.taSelectNoCard } : {}),
      ...(f.taRejectedNoCard !== null ? { more_archived_without_ai_scorecard: f.taRejectedNoCard } : {}),
      ...(f.taUndated !== null ? { decisions_without_a_date_on_record: f.taUndated } : {}),
    },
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
      ta_select_decided_on_the_day: f.taSelect,
      ta_rejected_decided_on_the_day: f.taRejected,
      ta_pending_open_backlog_all_days: f.taPending,
      more_moved_forward_without_ai_scorecard: f.taSelectNoCard,
      more_archived_without_ai_scorecard: f.taRejectedNoCard,
      decisions_without_a_date_on_record: f.taUndated,
      ta_select_by_stage: f.stages === null ? null : f.stages.map((s, i) => ({ stage_position: i + 1, candidates: s.candidates })),
    },
    ...(missing.length > 0 ? { not_available: missing } : {}),
    meaning: 'TA select and TA rejected are decisions made ON that day, for candidates with an AI scorecard (select = accepted in Ashby and the current stage entered that day; rejected = archived that day); a person who moved again later counts on the day of their latest move; the more_* figures are the same decisions for people with no AI scorecard, not counted in the tables; decisions_without_a_date_on_record are in no day; TA pending is the open backlog of all days; the stage names are in the untrusted block, numbered by stage_position; a share can pass one hundred percent because each step is that day\'s activity',
  };
  return { card, data, stageNames };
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
    scopeTitle = safeLabel(mObj(role.raw)?.title, 80, 'one agent');
  }
  const scopeLine = scope.kind === 'all' ? 'All jobs' : scope.kind === 'job' ? `Job: ${scopeTitle ?? 'one job'}` : `Agent: ${scopeTitle ?? 'one agent'}`;
  if (scopeTitle) untrusted.push({ source: scope.kind === 'job' ? 'ashby_job_title' : 'agent_title', text: scopeTitle });

  const f: Figures = {
    imported: null, dialled: null, connected: null, scored: null, select: null, borderline: null, reject: null, noVerdict: null,
    taSelect: null, taRejected: null, taSelectNoCard: null, taRejectedNoCard: null, taPending: null, taUndated: null, stages: null,
  };
  const state: { stopped: HikuHandlerResult | null } = { stopped: null };

  const specs = dailyFunnelSpecs(day, scope);
  const dbPart = async () => {
    for (const key of ['imported', 'dialled', 'connected'] as const) {
      const answer = await env.query(specs[key]);
      f[key] = answer.ok ? firstCount(answer.rows) : null;
    }
    // The TA decisions made on the day, with and without an AI scorecard, and those with no date: ONE read (the 0236
    // views: until they exist this answers not available). An incomplete answer (more / cut) is not used.
    const decided = await env.query(specs.decided);
    const d = decided.ok && !decided.more && !decided.cut ? decidedCounts(decided.rows, day) : null;
    if (d) {
      f.taSelect = d.card.accepted;
      f.taRejected = d.card.rejected;
      f.taSelectNoCard = d.other.accepted;
      f.taRejectedNoCard = d.other.rejected;
      f.taUndated = d.undated;
      if (d.card.accepted === 0) {
        f.stages = [];
      } else {
        const byStage = await env.query(specs.selectByStage);
        // A truncated or cut stage answer is incomplete: the table is not available, never "stage not in the catalogue".
        f.stages = byStage.ok && !byStage.more && !byStage.cut ? stageLines(byStage.rows, d.card.accepted) : null;
      }
    }
  };

  const scopeQuery: Record<string, string> = scope.kind === 'job' ? { job_id: scope.id } : scope.kind === 'agent' ? { role_id: scope.id } : {};
  const scopeBody: Record<string, string> = scope.kind === 'job' ? { job: scope.id } : scope.kind === 'agent' ? { role: scope.id } : {};
  const routePart = async () => {
    const [scored, pending] = await Promise.all([
      env.route(HIKU_CANDIDATE_ROUTES.scored, { query: { from: day, to: day, limit: '1', ...scopeQuery } }),
      env.route(HIKU_CANDIDATE_ROUTES.listPage, { body: { page: '1', size: '10', ...scopeBody, ta: 'pending' } }),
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
    if (pending.status === 'ok') {
      const total = mObj(pending.raw)?.total;
      // A capped total is a floor, not the number: not available.
      const capped = mObj(pending.raw)?.total_capped === true;
      f.taPending = !capped && typeof total === 'number' && Number.isInteger(total) && total >= 0 ? total : null;
    } else if (stops(pending)) {
      state.stopped = pending;
    }
  };

  await Promise.all([dbPart(), routePart()]);
  if (state.stopped) return { status: 'stop', result: state.stopped };
  if (Object.values(f).every((v) => v === null)) return { status: 'failed', code: 'report_unavailable' };

  const built = buildDailyFunnel({ day, scopeKind: scope.kind, scopeLine, readAt: readAtLabel(env.now), f });
  if (!built.card) return { status: 'failed', code: 'card_invalid' };
  if (built.stageNames.length > 0) untrusted.push({ source: 'ashby_stage_names', text: built.stageNames.map((name, i) => `${i + 1}: ${name}`).join('\n') });
  return { status: 'ok', card: built.card, data: built.data, ...(untrusted.length > 0 ? { untrusted } : {}) };
}

export const dailyFunnelReport: HikuReadyReport<Args> = {
  key: 'daily_funnel',
  tool: 'report.daily_funnel',
  label: 'Building the daily funnel',
  roles: ['admin'],
  input,
  description: 'THE tool for an end-of-day or one-day funnel ("today\'s funnel", "how did we do yesterday", "the funnel for <job>", "how many are in TA select, TA rejected and TA pending"): ONE call returns the whole report with every number already worked out, and the app draws its tables on the page. For one IST day (day as YYYY-MM-DD, default today in India; not after today) and, optionally, one Ashby job (job_name as the user said it, or job_id) or one agent (agent_id); without either it covers all jobs. It gives, as unique candidates: imported, dialled, connected (a person answered), scored, each with its share of the previous step; the AI recommendation of those scored (Select, Borderline, Reject, No verdict); the talent team\'s decisions MADE that day for candidates with an AI scorecard (TA select, with the named stage each is in now, in pipeline order; TA rejected), how many more moved forward or were archived without an AI scorecard, and the open TA backlog (TA pending, all days). Do NOT retype the tables: call it first, then add what the numbers mean, what stands out and anything it does not cover (a comparison with another day or week, a breakdown by recruiter or reason, who the people are) with other tools. A job name that fits none or several jobs answers with the matches to offer instead. A figure it could not read is null and listed in not_available: say so, never fill it in.',
  run: runDailyFunnel,
};
