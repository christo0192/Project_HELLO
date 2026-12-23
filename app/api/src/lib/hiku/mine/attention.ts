/**
 * Ask Hiku, slice M (ruling R71 item 3, design M1): "what needs my attention today".
 *
 * One builder, used by the read tool `attention.today` (in a turn, on the turn's session) and by
 * GET /api/hiku/attention (the home page block, on a session of its own). Every source is an EXISTING route,
 * called over loopback with the signed-in user's own token, so each route's role, ownership and switch rules
 * hold unchanged (an interviewer sees every candidate, as an admin does: M056). No model call, no write.
 *
 *   selects_unreviewed   POST /api/candidates/page {recommendation: advance, review: not_reviewed} three ways (all,
 *                        ta=pending, ta=any tracked): Selects to review = Ashby decision pending or unknown
 *                        (calibration slice 1; one already accepted or rejected in Ashby is not waiting)
 *   calling_halted       GET  /api/phone/halt-state (unaudited) admission.halted (+ reason)          0 or 1
 *   callbacks_overdue    full access (lib/rbac.ts: admin and interviewer): a slim service-role HEAD count on
 *                        phone_appointments by 0042's definition and up to five names (mine/store.ts
 *                        overdueCallbacks); not the phone health or calendar reads, which audit each call
 *   ashby_failed         GET  /api/integrations/ashby/mission-control/health  backlog.operationsFailed count
 *   agents_incomplete    Hiku's own slim read (mine/store.ts liveAgentGaps: no job description), over
 *                        the agents GET /api/roles lists (every one); Lexy agents skipped (review S3/S4)
 *   lexy_to_review       GET  /api/interview-rounds?view=to-review                                   count, names
 *   meet_today           GET  /api/interview-rounds/meet-bookings (today, IST)                        count (cancelled, failed and drained not counted)
 *   hiku_unclear         Hiku's own store: this user's confirmed actions whose outcome is not known   count
 *
 * Under a "My Hiku agent" without the calling area the calling items are left out, without the Ashby area
 * the Ashby and agent items (review N1).
 *
 * The links to Mission Control and Ashby Live Jobs are for admins only (M056): those two pages stay closed to
 * interviewers, so an interviewer gets the item and its count with no link.
 *
 * A source that fails, refuses or answers something unreadable makes its item `unavailable` ("could not
 * check"), never zero. Names: at most five per item, as the route gives them (R68), cleaned. Codes, counts
 * and links are fixed; nothing here is model text.
 */

import { hasFullAccess } from '../../rbac.js';
import { personName } from '../tools/person-text.js';
import type { HikuHandlerResult } from '../tools/registry.js';
import type { HikuRouteSpec } from '../route-client.js';

export const ATTENTION_ROUTES = Object.freeze({
  candidatesPage: { method: 'POST', template: '/api/candidates/page', params: {} },
  haltState: { method: 'GET', template: '/api/phone/halt-state', params: {} },
  ashbyHealth: { method: 'GET', template: '/api/integrations/ashby/mission-control/health', params: {} },
  lexyRounds: { method: 'GET', template: '/api/interview-rounds', params: {}, query: { view: 'code', page_size: 'int' } },
  meetBookings: { method: 'GET', template: '/api/interview-rounds/meet-bookings', params: {}, query: { from: 'instant', to: 'instant', status: 'code', limit: 'int' } },
} as const satisfies Record<string, HikuRouteSpec>);

export const ATTENTION_CODES = [
  'calling_halted',
  'hiku_unclear',
  'selects_unreviewed',
  'callbacks_overdue',
  'lexy_to_review',
  'meet_today',
  'ashby_failed',
  'agents_incomplete',
] as const;
export type HikuAttentionCode = (typeof ATTENTION_CODES)[number];

export const ATTENTION_NAMES_MAX = 5;

export interface HikuAttentionItem {
  code: HikuAttentionCode;
  /** `unavailable`: the source could not be read ("could not check"); its count is null then. */
  state: 'ok' | 'unavailable';
  count: number | null;
  names: string[];
  /** More than the names shown. */
  more: boolean;
  /** calling_halted only: the halt's reason code. */
  reason: string | null;
  /**
   * selects_unreviewed only (calibration slice 1): the count split by what the talent team did in Ashby.
   * `count` = pending + unknown; `names` are the pending ones, `unknown_names` the unknown ones. With the
   * TA decision switched off `decision_known` is false and every one is unknown.
   */
  ashby?: { decision_known: boolean; pending: number | null; unknown: number; already_decided: number | null; unknown_names: string[] };
  /** The page that holds the list, or null when the user's role has no such page. */
  link: string | null;
  /** That page's name in the web menu (R64), for the model to name it: never a path or a guess. */
  page: string | null;
}

/** The menu's own name for each link (web Layout.tsx; page-names.test.ts pins them). */
export const ATTENTION_PAGE_NAMES: Readonly<Record<string, string>> = Object.freeze({
  '/mission-control': 'Mission Control',
  '/ask-hiku': 'Ask Hiku',
  '/candidates': 'Candidates',
  '/interviews': 'R1 interviews',
  '/phone-calendar': 'Phone calendar',
  '/ashby-mission-control': 'Ashby Live Jobs',
  '/roles': 'Agents',
});

/** The menu name of a link: the page part of the path, before any `?` or a sub-page. */
export function pageNameOf(link: string | null): string | null {
  if (!link) return null;
  const base = `/${link.split('?')[0].split('/').filter(Boolean)[0] ?? ''}`;
  return ATTENTION_PAGE_NAMES[base] ?? null;
}

export interface HikuAttention {
  /** Today's IST day. */
  day: string;
  items: HikuAttentionItem[];
  /** Every item read and every count zero. */
  quiet: boolean;
}

export interface HikuAttentionDeps {
  /** One loopback call of the list above (the route client, bound to a session). */
  call: (route: HikuRouteSpec, body?: unknown, query?: Record<string, string>) => Promise<HikuHandlerResult>;
  /** This user's confirmed Hiku actions with no outcome yet. */
  unresolvedActions: () => Promise<number>;
  /** Christy callbacks overdue (count and up to five names). Called only for a role with full access. */
  overdueCallbacks: () => Promise<{ count: number; names: string[] }>;
  /** Live phone agents without a scorecard or questions (slim). */
  agentGaps: () => Promise<{ count: number; titles: string[] }>;
  /** Areas a chat's own agent has off (review N1): their items are left out. */
  areasOff?: { calling?: boolean; ashby?: boolean };
  role: 'admin' | 'interviewer';
  clock: () => number;
  /** How long each source took (fixed names and milliseconds), for the log. */
  onTimings?: (ms: Record<string, number>) => void;
}

type Obj = Record<string, unknown>;
const obj = (v: unknown): Obj | null => (v && typeof v === 'object' && !Array.isArray(v) ? (v as Obj) : null);
const arr = (v: unknown, max = 500): unknown[] => (Array.isArray(v) ? v.slice(0, max) : []);
const count = (v: unknown): number | null => (typeof v === 'number' && Number.isInteger(v) && v >= 0 && v <= 10_000_000 ? v : null);
const code = (v: unknown): string | null => (typeof v === 'string' && /^[a-z][a-z0-9_]{0,63}$/.test(v) ? v : null);

const DAY_MS = 24 * 60 * 60 * 1000;
const IST_MS = 330 * 60 * 1000;
const NOT_A_BOOKING = new Set(['cancelled', 'failed', 'drained']);

function istDay(nowMs: number): string {
  return new Date(nowMs + IST_MS).toISOString().slice(0, 10);
}

function item(code_: HikuAttentionCode, link: string | null, value: { count: number; names?: string[]; more?: boolean; reason?: string | null } | null): HikuAttentionItem {
  const page = pageNameOf(link);
  if (!value) return { code: code_, state: 'unavailable', count: null, names: [], more: false, reason: null, link, page };
  const names = (value.names ?? []).slice(0, ATTENTION_NAMES_MAX);
  return { code: code_, state: 'ok', count: value.count, names, more: value.more ?? value.count > names.length, reason: value.reason ?? null, link, page };
}

function namesOf(rows: unknown[], key: string): string[] {
  const out: string[] = [];
  for (const r of rows) {
    if (out.length >= ATTENTION_NAMES_MAX) break;
    const name = personName(obj(r)?.[key]).name;
    if (name) out.push(name);
  }
  return out;
}

/** An agent's title as a plain short line (agents are staff-named; still cleaned). */
function agentTitle(value: unknown): string | null {
  if (typeof value !== 'string') return null;
  const t = value.normalize('NFKC').replace(/[\u0000-\u001F\u007F-\u009F​-‏‪-‮⁠-⁩﻿]/g, ' ').replace(/\s+/g, ' ').trim();
  if (t === '') return null;
  return t.length > 80 ? `${t.slice(0, 80)}…` : t;
}

const SELECTS_LINK = '/candidates?recommendation=advance&review=not_reviewed';

/**
 * The "Selects to review" item (calibration slice 1) from three reads of the user's own list: every
 * unreviewed Select (`all`, size 50), those with the Ashby decision `pending`, and those with any tracked
 * decision. The count is pending + unknown (unknown = all - tracked); `ashby` splits it. While the TA
 * decision is switched off the list carries no decision on any row and refuses the `ta` filter: every
 * unreviewed Select is then unknown (`decision_known: false`). A failed read is "could not check".
 */
export function selectsToReview(all: Obj | null, pending: Obj | null, tracked: Obj | null): HikuAttentionItem {
  const allTotal = count(all?.total);
  if (!all || allTotal === null) return item('selects_unreviewed', SELECTS_LINK, null);
  const rows = arr(all.rows, 50).map(obj).filter((r): r is Obj => r !== null);
  // The decision is on every row while the switch is on (null when unknown), on none while it is off.
  const switchedOff = rows.length > 0 && rows.every((r) => !Object.prototype.hasOwnProperty.call(r, 'ta_decision'));
  if (switchedOff || (rows.length === 0 && (!pending || !tracked))) {
    if (allTotal > 0 && !switchedOff) return item('selects_unreviewed', SELECTS_LINK, null);
    const v = item('selects_unreviewed', SELECTS_LINK, { count: allTotal, names: [] });
    return { ...v, ashby: { decision_known: false, pending: null, unknown: allTotal, already_decided: null, unknown_names: namesOf(rows, 'name') } };
  }
  const pendingTotal = count(pending?.total);
  const trackedTotal = count(tracked?.total);
  if (!pending || !tracked || pendingTotal === null || trackedTotal === null || trackedTotal > allTotal || pendingTotal > trackedTotal) {
    return item('selects_unreviewed', SELECTS_LINK, null);
  }
  const unknown = allTotal - trackedTotal;
  const unknownNames = namesOf(rows.filter((r) => r.ta_decision === null || r.ta_decision === undefined), 'name');
  const pendingNames = namesOf(arr(pending.rows, 10), 'name');
  const link = unknown === 0 ? `${SELECTS_LINK}&ta=pending` : SELECTS_LINK;
  const v = item('selects_unreviewed', link, { count: pendingTotal + unknown, names: pendingNames, more: pendingTotal > pendingNames.length });
  return { ...v, ashby: { decision_known: true, pending: pendingTotal, unknown, already_decided: trackedTotal - pendingTotal, unknown_names: unknownNames } };
}

/** Build today's list. Never throws: a failed source is an `unavailable` item. */
export async function buildAttention(deps: HikuAttentionDeps): Promise<HikuAttention> {
  const now = deps.clock();
  const day = istDay(now);
  // Two different questions (M056): may they see the calling facts, and may they open the admin pages.
  const fullAccess = hasFullAccess(deps.role);
  const opensAdminPages = deps.role === 'admin';
  const read = async (route: HikuRouteSpec, body?: unknown, query?: Record<string, string>): Promise<Obj | unknown[] | null> => {
    try {
      const r = await deps.call(route, body, query);
      if (r.status !== 'ok') return null;
      return Array.isArray(r.raw) ? r.raw : obj(r.raw);
    } catch {
      return null;
    }
  };

  /** One source: null when it failed (its item says "could not check"); its time goes to the log, code and ms only. */
  const took: Record<string, number> = {};
  const timed = async <T>(name: string, run: () => Promise<T>): Promise<T | null> => {
    const started = Date.now();
    try {
      return await run();
    } catch {
      return null;
    } finally {
      took[name] = Date.now() - started;
    }
  };

  // All at once (they are independent reads): one after another took 2.6 s on production, 2026-12-16. The same
  // calls as before, so the per-turn cap and the per-user limiter see no more of them. (A 429 to one no longer
  // holds back the others: they are already sent.)
  const callingOn = deps.areasOff?.calling !== true;
  const ashbyOn = deps.areasOff?.ashby !== true;
  const dayStart = new Date(Date.parse(`${day}T00:00:00.000Z`) - IST_MS);
  const started = Date.now();
  // Selects to review (calibration slice 1): only those the talent team has not decided in Ashby. Three list
  // reads at once: every unreviewed Select (its rows carry the decision), the pending ones, and every tracked
  // one (so "unknown" = all - tracked is the list's own count, never a guess from one page of rows).
  const selects = { recommendation: 'advance', review: 'not_reviewed', page: '1' };
  // One timing for the three (the log code has room for nine fields).
  const [selectReads, phoneRaw, ashbyRaw, gaps, roundsRaw, meetRaw, unresolvedRaw, overdue] = await Promise.all([
    timed('candidates', () => Promise.all([
      read(ATTENTION_ROUTES.candidatesPage, { ...selects, size: '50' }),
      read(ATTENTION_ROUTES.candidatesPage, { ...selects, ta: 'pending', size: '10' }),
      read(ATTENTION_ROUTES.candidatesPage, { ...selects, ta: 'accepted,rejected,pending', size: '10' }),
    ])),
    callingOn ? timed('halt', () => read(ATTENTION_ROUTES.haltState)) : null,
    ashbyOn ? timed('ashby', () => read(ATTENTION_ROUTES.ashbyHealth)) : null,
    ashbyOn ? timed('agents', () => deps.agentGaps()) : null,
    timed('lexy', () => read(ATTENTION_ROUTES.lexyRounds, undefined, { view: 'to-review', page_size: '10' })),
    timed('meet', () => read(ATTENTION_ROUTES.meetBookings, undefined, { from: dayStart.toISOString(), to: new Date(dayStart.getTime() + DAY_MS).toISOString(), limit: '100' })),
    timed('unresolved', () => deps.unresolvedActions()),
    // Full access only (review N5); "could not check" only when the read really failed.
    callingOn && fullAccess ? timed('callbacks', () => deps.overdueCallbacks()) : null,
  ]);
  deps.onTimings?.({ total_ms: Date.now() - started, ...took });
  const [pageRaw, pendingRaw, trackedRaw] = selectReads ?? [null, null, null];
  const page = obj(pageRaw);
  const phone = obj(phoneRaw);
  const ashby = obj(ashbyRaw);
  const rounds = obj(roundsRaw);
  const meet = obj(meetRaw);
  const unresolved = count(unresolvedRaw);

  const items: HikuAttentionItem[] = [];

  // Calling halted (the reason code with it); a missing admission block is "could not check" (review N5).
  const admission = obj(phone?.admission);
  if (callingOn) {
    items.push(item('calling_halted', opensAdminPages ? '/mission-control' : null,
      phone && admission && typeof admission.halted === 'boolean'
        ? { count: admission.halted ? 1 : 0, names: [], more: false, reason: admission.halted ? code(admission.halt_reason) : null }
        : null));
  }

  items.push(item('hiku_unclear', '/ask-hiku', unresolved === null ? null : { count: unresolved }));

  // Selects to review: unreviewed Selects whose Ashby decision is pending or unknown (never one already
  // accepted or rejected in Ashby). Unknown is counted and named apart, as unknown.
  items.push(selectsToReview(page, obj(pendingRaw), obj(trackedRaw)));

  if (callingOn && fullAccess) {
    items.push(item('callbacks_overdue', '/phone-calendar', overdue ? { count: overdue.count, names: overdue.names.map((n) => personName(n).name).filter((n): n is string => n !== null) } : null));
  }

  const countsTo = count(obj(rounds?.counts)?.['to-review']) ?? (rounds?.view === 'to-review' ? count(rounds?.total) : null);
  items.push(item('lexy_to_review', '/interviews?view=to-review',
    rounds && countsTo !== null ? { count: countsTo, names: namesOf(arr(rounds.rounds, 10), 'candidate_name') } : null));

  const bookings = meet && Array.isArray(meet.bookings) ? arr(meet.bookings, 100).filter((b) => !NOT_A_BOOKING.has(String(obj(b)?.status ?? ''))) : null;
  items.push(item('meet_today', '/interviews/meet-bookings',
    bookings ? { count: bookings.length, more: typeof meet?.next_cursor === 'string' && meet.next_cursor !== '' } : null));

  if (ashbyOn) {
    const failed = count(obj(ashby?.backlog)?.operationsFailed);
    items.push(item('ashby_failed', opensAdminPages ? '/ashby-mission-control' : null, ashby && failed !== null ? { count: failed } : null));
    items.push(item('agents_incomplete', '/roles', gaps ? { count: gaps.count, names: gaps.titles.map((t) => agentTitle(t)).filter((t): t is string => t !== null) } : null));
  }

  // The order of ATTENTION_CODES (most urgent first).
  items.sort((a, b) => ATTENTION_CODES.indexOf(a.code) - ATTENTION_CODES.indexOf(b.code));
  const quiet = items.every((i) => i.state === 'ok' && i.count === 0);
  return { day, items, quiet };
}

const TIMING_KEYS = { total_ms: 't', candidates: 'c', halt: 'h', ashby: 'a', agents: 'g', lexy: 'l', meet: 'm', unresolved: 'u', callbacks: 'b' } as const;

/**
 * The times as one log code, e.g. `t812:c640:h90` (t is the total, the rest one letter per source, ms). The
 * logger keeps a code only when it is letters, digits and `_:.-`, at most 64 characters; anything else is
 * dropped without a word, so nine fields of at most five digits (62 characters).
 */
export function attentionTimingsCode(ms: Record<string, number>): string {
  return Object.entries(TIMING_KEYS)
    .filter(([name]) => Number.isFinite(ms[name]))
    .map(([name, key]) => `${key}${Math.min(99_999, Math.max(0, Math.round(ms[name])))}`)
    .join(':');
}

/** The tool's summary row: codes, states and counts only (no name is ever stored with a tool call). */
export function attentionSummary(a: HikuAttention): Record<string, unknown> {
  return {
    day: a.day,
    quiet: a.quiet,
    items: a.items.map((i) => ({ code: i.code, state: i.state, count: i.count, ...(i.ashby ? { ashby_pending: i.ashby.pending, ashby_unknown: i.ashby.unknown } : {}) })),
  };
}
