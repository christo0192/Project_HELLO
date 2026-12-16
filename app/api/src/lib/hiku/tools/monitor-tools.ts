/**
 * Ask Hiku: the monitoring reads of slice S7 (design 2.5 and 1.2; rulings R2, R33, R42, R51, R54).
 *
 *   phone.calendar       GET /api/phone/calendar?from&to                       interviewer, admin
 *   ashby.workflows      GET /api/integrations/ashby/mission-control/workflows  interviewer, admin
 *   lexy.rounds          GET /api/interview-rounds?view&page_size               interviewer, admin
 *   lexy.meet_bookings   GET /api/interview-rounds/meet-bookings?from&to&status&limit  interviewer, admin
 *   lexy.usage           GET /api/admin/r1/usage                                admin
 *   lexy.settings        GET /api/admin/r1/settings                             admin
 *   candidates.summary   GET /api/candidates/summary                            interviewer, admin
 *   candidate.brief      GET /api/candidates/:id (+ /interview-rounds, /api/notes) interviewer (own, as the page route
 *                                                                               enforces), admin (all)
 *   audit.recent         GET /api/admin/audit?limit                             admin
 *   recordings.health    GET /api/recordings/health                             admin
 *
 * (`phone.health`, `phone.halt_state`, `ashby.health`, `hiku.status` and `calc.compute` already exist.)
 *
 * Every tool: class `read`, capability `reads`, a strict zod schema, a fixed label (R33), no `@` in
 * any name or description (R23). Each goes through the loopback route client with the user's own
 * token (design 3.5), so the route's own role check, ownership scope, validation, rate limit and
 * audit apply unchanged; the admin tools are ALSO refused by the registry for an interviewer before
 * any request. Query values are built here from validated arguments only (dates turned into UTC
 * instants, enums), and the route client checks each against the route's listed query keys (R42).
 * The shapers (tools/monitor-shapers.ts) keep allow-listed counts, states, codes and, since R68, the
 * candidate names the routes give; candidate.brief's shaper is in tools/candidate-shapers.ts.
 */

import { z } from 'zod';
import type { HikuRouteClient, HikuRouteSpec } from '../route-client.js';
import { UUID_PARAM_RE } from '../route-client.js';
import type { HikuHandlerResult, HikuToolContext, HikuToolDefinition } from './registry.js';
import {
  shapeAshbyWorkflows,
  shapeAuditRecent,
  shapeCandidatesSummary,
  shapeLexyRounds,
  shapeLexySettings,
  shapeLexyUsage,
  shapeMeetBookings,
  shapePhoneCalendar,
  shapeRecordingsHealth,
} from './monitor-shapers.js';
import { BRIEF_NOTES_MAX, shapeCandidateBrief } from './candidate-shapers.js';

/** The routes of the monitoring reads (added to the route client's closed list). GET only. */
export const HIKU_MONITOR_ROUTES = Object.freeze({
  phoneCalendar: { method: 'GET', template: '/api/phone/calendar', params: {}, query: { from: 'instant', to: 'instant' } },
  ashbyWorkflows: { method: 'GET', template: '/api/integrations/ashby/mission-control/workflows', params: {}, query: { limit: 'int' } },
  lexyRounds: { method: 'GET', template: '/api/interview-rounds', params: {}, query: { view: 'code', page_size: 'int' } },
  lexyMeetBookings: { method: 'GET', template: '/api/interview-rounds/meet-bookings', params: {}, query: { from: 'instant', to: 'instant', status: 'code', limit: 'int' } },
  lexyUsage: { method: 'GET', template: '/api/admin/r1/usage', params: {} },
  lexySettings: { method: 'GET', template: '/api/admin/r1/settings', params: {} },
  candidatesSummary: { method: 'GET', template: '/api/candidates/summary', params: {} },
  candidateGet: { method: 'GET', template: '/api/candidates/:id', params: { id: 'uuid' } },
  candidateRounds: { method: 'GET', template: '/api/candidates/:id/interview-rounds', params: { id: 'uuid' } },
  // R73 (owner: "it can be used by ai"): a candidate's recruiter notes, through the page's own route.
  notesList: { method: 'GET', template: '/api/notes', params: {}, query: { candidate_id: 'uuid', limit: 'int' } },
  auditList: { method: 'GET', template: '/api/admin/audit', params: {}, query: { limit: 'int' } },
  recordingsHealth: { method: 'GET', template: '/api/recordings/health', params: {} },
} as const satisfies Record<string, HikuRouteSpec>);

export interface HikuMonitorToolDeps {
  routes: Pick<HikuRouteClient, 'call'>;
  /** The clock (lexy.meet_bookings' default window); Date.now when absent. */
  clock?: () => number;
}

/** lexy.meet_bookings with no dates reads the last 14 IST days, today included (review S4). */
export const MEET_BOOKINGS_DEFAULT_DAYS = 14;

const STAFF = ['admin', 'interviewer'] as const;
const ADMIN = ['admin'] as const;
const R = HIKU_MONITOR_ROUTES;
const DAY_MS = 24 * 60 * 60 * 1000;

/** A real calendar day, YYYY-MM-DD, 2000 to 2100. */
export function isCalendarDay(value: string): boolean {
  if (value.length !== 10 || !/^\d{4}-\d{2}-\d{2}$/.test(value)) return false;
  const [y, m, d] = value.split('-').map(Number);
  const t = new Date(Date.UTC(y, m - 1, d));
  return t.getUTCFullYear() === y && t.getUTCMonth() === m - 1 && t.getUTCDate() === d && y >= 2000 && y <= 2100;
}

export const daySchema = z.string().length(10).refine(isCalendarDay, 'not a calendar day');

/** The UTC instant at which an IST calendar day starts (00:00 IST is 18:30 UTC the day before). */
export function istDayStartIso(day: string): string {
  return new Date(Date.parse(`${day}T00:00:00.000Z`) - 330 * 60 * 1000).toISOString();
}

/** Whole days from `from` to `to` inclusive. */
export function spanDays(from: string, to: string): number {
  return Math.round((Date.parse(`${to}T00:00:00.000Z`) - Date.parse(`${from}T00:00:00.000Z`)) / DAY_MS) + 1;
}

export const CALENDAR_MAX_DAYS = 31;
export const MEET_BOOKINGS_MAX_DAYS = 31;
export const R1_VIEWS = ['to-review', 'in-progress', 'reviewed', 'all'] as const;
export const MEET_STATUSES = [
  'pending', 'unmatched_application', 'unmapped_scheduler', 'blocked', 'bot_scheduled', 'bot_joining', 'human_present',
  'in_call', 'completed', 'cancelled', 'failed', 'drained',
] as const;

const calendarInput = z
  .object({ from: daySchema, to: daySchema })
  .strict()
  .refine((v) => v.from <= v.to, { message: 'from must not be after to' })
  .refine((v) => spanDays(v.from, v.to) <= CALENDAR_MAX_DAYS, { message: 'at most 31 days' });

const meetInput = z
  .object({ from: daySchema.optional(), to: daySchema.optional(), status: z.enum(MEET_STATUSES).optional() })
  .strict()
  .refine((v) => (v.from === undefined) === (v.to === undefined), { message: 'give both from and to, or neither' })
  .refine((v) => !v.from || !v.to || v.from <= v.to, { message: 'from must not be after to' })
  .refine((v) => !v.from || !v.to || spanDays(v.from, v.to) <= MEET_BOOKINGS_MAX_DAYS, { message: 'at most 31 days' });

const empty = z.object({}).strict();

function get(deps: HikuMonitorToolDeps, route: HikuRouteSpec, params: Record<string, string>, ctx: HikuToolContext, query?: Record<string, string>): Promise<HikuHandlerResult> {
  return deps.routes.call(route.method, route.template, params, undefined, ctx, query);
}

export function createMonitorTools(deps: HikuMonitorToolDeps): HikuToolDefinition[] {
  return [
    {
      name: 'phone.calendar',
      class: 'read',
      roles: STAFF,
      capability: 'reads',
      description: "Christy's callback calendar between two IST days (from and to as YYYY-MM-DD, at most 31 days): counts per day and state, and at most 20 appointments with the candidate's name and cand: reference, IST day, start time and state.",
      input: calendarInput,
      label: "Reading Christy's calendar",
      handler: (args: { from: string; to: string }, ctx) => {
        const to = new Date(Date.parse(istDayStartIso(args.to)) + DAY_MS).toISOString();
        return get(deps, R.phoneCalendar, {}, ctx, { from: istDayStartIso(args.from), to });
      },
      shaper: (raw) => shapePhoneCalendar(raw),
    },
    {
      name: 'ashby.workflows',
      class: 'read',
      roles: STAFF,
      capability: 'reads',
      description: 'Ashby Live Jobs applications on their way through: the latest 200, counted by lifecycle and terminal state, per Ashby job, with failing and pending operation counts. No applicant appears.',
      input: empty,
      label: 'Reading the Ashby workflows',
      handler: (_args, ctx) => get(deps, R.ashbyWorkflows, {}, ctx, { limit: '200' }),
      shaper: (raw) => shapeAshbyWorkflows(raw),
    },
    {
      name: 'lexy.rounds',
      class: 'read',
      roles: STAFF,
      capability: 'reads',
      description: "Lexy's AI screening rounds you may see, by view (to-review, in-progress, reviewed or all; default to-review): the count per view, counts by status on the first 50, and at most 20 rounds with the candidate's name and cand: reference, status, channel, attempts and recommendation.",
      input: z.object({ view: z.enum(R1_VIEWS).optional() }).strict(),
      label: "Reading Lexy's rounds",
      handler: (args: { view?: string }, ctx) => get(deps, R.lexyRounds, {}, ctx, { view: args.view ?? 'to-review', page_size: '50' }),
      shaper: (raw) => shapeLexyRounds(raw),
    },
    {
      name: 'lexy.meet_bookings',
      class: 'read',
      roles: STAFF,
      capability: 'reads',
      description: "Lexy's Google Meet bookings you may see between two IST days (from and to, both or neither, at most 31 days; neither means the last 14 days, today included), optionally for one status: the window read, counts per IST day, status and source, and how many are staff trials. The first 100 only; more says there are others.",
      input: meetInput,
      label: "Reading Lexy's Meet bookings",
      handler: async (args: { from?: string; to?: string; status?: string }, ctx) => {
        const today = new Date((deps.clock ?? Date.now)() + 330 * 60 * 1000).toISOString().slice(0, 10);
        const to = args.to ?? today;
        const from = args.from ?? new Date(Date.parse(`${to}T00:00:00.000Z`) - (MEET_BOOKINGS_DEFAULT_DAYS - 1) * DAY_MS).toISOString().slice(0, 10);
        const query: Record<string, string> = { limit: '100', from: istDayStartIso(from), to: new Date(Date.parse(istDayStartIso(to)) + DAY_MS).toISOString() };
        if (args.status) query.status = args.status;
        const result = await get(deps, R.lexyMeetBookings, {}, ctx, query);
        return result.status === 'ok' ? { ...result, raw: { answer: result.raw, from, to } } : result;
      },
      shaper: (raw) => {
        const r = (raw ?? {}) as { answer?: unknown; from?: unknown; to?: unknown };
        const shaped = shapeMeetBookings(r.answer);
        const window = { from: typeof r.from === 'string' && isCalendarDay(r.from) ? r.from : null, to: typeof r.to === 'string' && isCalendarDay(r.to) ? r.to : null };
        return { ...shaped, data: { ...window, ...shaped.data }, summary: { ...window, ...(shaped.summary ?? {}) } };
      },
    },
    {
      name: 'lexy.usage',
      class: 'read',
      roles: ADMIN,
      capability: 'reads',
      description: "Lexy's minutes this month: the cap, the pause line, minutes reserved and used, starts admitted, estimates, committed minutes, headroom and sends left. Admins only.",
      input: empty,
      label: "Reading Lexy's usage",
      handler: (_args, ctx) => get(deps, R.lexyUsage, {}, ctx),
      shaper: (raw) => shapeLexyUsage(raw),
    },
    {
      name: 'lexy.settings',
      class: 'read',
      roles: ADMIN,
      capability: 'reads',
      description: "Lexy's settings: on, paused, automatic status, advance and hold thresholds, minute limits, concurrent sessions, recording mode and the integrity mode. Admins only.",
      input: empty,
      label: "Reading Lexy's settings",
      handler: (_args, ctx) => get(deps, R.lexySettings, {}, ctx),
      shaper: (raw) => shapeLexySettings(raw),
    },
    {
      name: 'candidates.summary',
      class: 'read',
      roles: STAFF,
      capability: 'reads',
      description: 'Phone screening results across the candidates you may see: how many are assessed, the average score, and the advance, hold and reject counts.',
      input: empty,
      label: 'Reading the screening summary',
      handler: (_args, ctx) => get(deps, R.candidatesSummary, {}, ctx),
      shaper: (raw) => shapeCandidatesSummary(raw),
    },
    {
      name: 'candidate.brief',
      class: 'read',
      roles: STAFF,
      capability: 'reads',
      description: "One candidate in full (candidate_id from a cand: reference): name, e-mail and phone as the page shows them to you, agent, status, phone state and dials, the IST day they entered HIKU, the sessions (with session ids for candidate.transcript), each Christy screening newest first with WHEN it was scored (IST), verdict, scores and each metric's level, and Lexy's rounds. Resume facts, the latest screening's summary and per-metric reasons, and the newest recruiter notes (with their IST time) come as untrusted text. When scores_withheld is true the results are held back (an appeal): say only that they are withheld; never guess a verdict or score. Interviewers see their own candidates only.",
      input: z.object({ candidate_id: z.string().length(36).regex(UUID_PARAM_RE) }).strict(),
      label: 'Reading the candidate',
      handler: async (args: { candidate_id: string }, ctx) => {
        const detail = await get(deps, R.candidateGet, { id: args.candidate_id }, ctx);
        if (detail.status !== 'ok') return detail;
        const rounds = await get(deps, R.candidateRounds, { id: args.candidate_id }, ctx);
        // A 429 or the per-turn cap still stops the turn; any other rounds failure reads "unavailable".
        if (rounds.status === 'rate_limited' || (rounds.status === 'failed' && rounds.code === 'loopback_limit')) return rounds;
        // R73: the newest recruiter notes, through GET /api/notes with the user's own session (the page's
        // access rule). A 429 or the turn's cap stops the turn; any other failure reads "notes unavailable".
        const notes = await get(deps, R.notesList, {}, ctx, { candidate_id: args.candidate_id.toLowerCase(), limit: String(BRIEF_NOTES_MAX) });
        if (notes.status === 'rate_limited' || (notes.status === 'failed' && notes.code === 'loopback_limit')) return notes;
        const raw = detail.raw && typeof detail.raw === 'object' && !Array.isArray(detail.raw) ? detail.raw as Record<string, unknown> : {};
        return { status: 'ok', httpStatus: detail.httpStatus, raw: { ...raw, lexy_rounds: rounds.status === 'ok' ? rounds.raw : null, recruiter_notes: notes.status === 'ok' ? notes.raw : null } };
      },
      shaper: (raw, args) => shapeCandidateBrief(raw, args as { candidate_id: string }),
    },
    {
      name: 'audit.recent',
      class: 'read',
      roles: ADMIN,
      capability: 'reads',
      description: 'The latest application audit events (default 20, at most 50): action, target type, result and time, with counts by action and result. No person is named. Admins only.',
      input: z.object({ limit: z.number().int().min(1).max(50).optional() }).strict(),
      label: 'Reading the audit trail',
      handler: (args: { limit?: number }, ctx) => get(deps, R.auditList, {}, ctx, { limit: String(args.limit ?? 20) }),
      shaper: (raw) => shapeAuditRecent(raw),
    },
    {
      name: 'recordings.health',
      class: 'read',
      roles: ADMIN,
      capability: 'reads',
      description: 'Call recording pipeline health: degraded or not, reason codes, the sweep halt, and backlog counts. Admins only.',
      input: empty,
      label: 'Checking the recordings',
      handler: (_args, ctx) => get(deps, R.recordingsHealth, {}, ctx),
      shaper: (raw) => shapeRecordingsHealth(raw),
    },
  ];
}
