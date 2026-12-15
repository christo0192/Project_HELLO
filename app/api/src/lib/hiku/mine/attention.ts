/**
 * Ask Hiku, slice M (ruling R71 item 3, design M1): "what needs my attention today".
 *
 * One builder, used by the read tool `attention.today` (in a turn, on the turn's session) and by
 * GET /api/hiku/attention (the home page block, on a session of its own). Every source is an EXISTING route,
 * called over loopback with the signed-in user's own token, so each route's role, ownership and switch rules
 * hold unchanged (an interviewer sees their own candidates only). No model call, no write.
 *
 *   selects_unreviewed   POST /api/candidates/page {recommendation: advance, review: not_reviewed}   total, names
 *   callbacks_overdue    GET  /api/phone/health  appointments.overdue                               count
 *   calling_halted       GET  /api/phone/health  admission.halted (+ reason)                         0 or 1
 *   ashby_failed         GET  /api/integrations/ashby/mission-control/health  backlog.operationsFailed count
 *   agents_incomplete    GET  /api/roles  live (an enabled mapping) without a scorecard or (phone) questions; agent names
 *   lexy_to_review       GET  /api/interview-rounds?view=to-review                                   count, names
 *   meet_today           GET  /api/interview-rounds/meet-bookings (today, IST)                        count (cancelled, failed and drained not counted)
 *   hiku_unclear         Hiku's own store: this user's confirmed actions whose outcome is not known   count
 *
 * A source that fails, refuses or answers something unreadable makes its item `unavailable` ("could not
 * check"), never zero. Names: at most five per item, as the route gives them (R68), cleaned. Codes, counts
 * and links are fixed; nothing here is model text.
 */

import { personName } from '../tools/person-text.js';
import type { HikuHandlerResult } from '../tools/registry.js';
import type { HikuRouteSpec } from '../route-client.js';

export const ATTENTION_ROUTES = Object.freeze({
  candidatesPage: { method: 'POST', template: '/api/candidates/page', params: {} },
  phoneHealth: { method: 'GET', template: '/api/phone/health', params: {} },
  ashbyHealth: { method: 'GET', template: '/api/integrations/ashby/mission-control/health', params: {} },
  roles: { method: 'GET', template: '/api/roles', params: {} },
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
  /** The page that holds the list, or null when the user's role has no such page. */
  link: string | null;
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
  role: 'admin' | 'interviewer';
  clock: () => number;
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
  if (!value) return { code: code_, state: 'unavailable', count: null, names: [], more: false, reason: null, link };
  const names = (value.names ?? []).slice(0, ATTENTION_NAMES_MAX);
  return { code: code_, state: 'ok', count: value.count, names, more: value.more ?? value.count > names.length, reason: value.reason ?? null, link };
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

/** Build today's list. Never throws: a failed source is an `unavailable` item. */
export async function buildAttention(deps: HikuAttentionDeps): Promise<HikuAttention> {
  const now = deps.clock();
  const day = istDay(now);
  const admin = deps.role === 'admin';
  const read = async (route: HikuRouteSpec, body?: unknown, query?: Record<string, string>): Promise<Obj | unknown[] | null> => {
    try {
      const r = await deps.call(route, body, query);
      if (r.status !== 'ok') return null;
      return Array.isArray(r.raw) ? r.raw : obj(r.raw);
    } catch {
      return null;
    }
  };

  // One at a time: six loopback calls, well under the per-turn cap and the per-user limiter.
  const page = obj(await read(ATTENTION_ROUTES.candidatesPage, { recommendation: 'advance', review: 'not_reviewed', page: '1', size: '10' }));
  const phone = obj(await read(ATTENTION_ROUTES.phoneHealth));
  const ashby = obj(await read(ATTENTION_ROUTES.ashbyHealth));
  const roles = await read(ATTENTION_ROUTES.roles);
  const rounds = obj(await read(ATTENTION_ROUTES.lexyRounds, undefined, { view: 'to-review', page_size: '10' }));
  const dayStart = new Date(Date.parse(`${day}T00:00:00.000Z`) - IST_MS);
  const meet = obj(await read(ATTENTION_ROUTES.meetBookings, undefined, { from: dayStart.toISOString(), to: new Date(dayStart.getTime() + DAY_MS).toISOString(), limit: '100' }));
  let unresolved: number | null = null;
  try {
    unresolved = count(await deps.unresolvedActions());
  } catch {
    unresolved = null;
  }

  const items: HikuAttentionItem[] = [];

  // Calling halted (the reason code with it).
  const admission = obj(phone?.admission);
  items.push(item('calling_halted', admin ? '/mission-control' : null,
    phone && admission && typeof admission.halted === 'boolean'
      ? { count: admission.halted ? 1 : 0, names: [], more: false, reason: admission.halted ? code(admission.halt_reason) : null }
      : null));

  items.push(item('hiku_unclear', '/ask-hiku', unresolved === null ? null : { count: unresolved }));

  // Selects nobody has reviewed: the list's own total, the newest names.
  const pageTotal = count(page?.total);
  items.push(item('selects_unreviewed', '/candidates?recommendation=advance&review=not_reviewed',
    page && pageTotal !== null ? { count: pageTotal, names: namesOf(arr(page.rows, 10), 'name') } : null));

  const overdue = count(obj(phone?.appointments)?.overdue);
  items.push(item('callbacks_overdue', '/phone-calendar', phone && overdue !== null ? { count: overdue } : null));

  const countsTo = count(obj(rounds?.counts)?.['to-review']) ?? (rounds?.view === 'to-review' ? count(rounds?.total) : null);
  items.push(item('lexy_to_review', '/interviews?view=to-review',
    rounds && countsTo !== null ? { count: countsTo, names: namesOf(arr(rounds.rounds, 10), 'candidate_name') } : null));

  const bookings = meet && Array.isArray(meet.bookings) ? arr(meet.bookings, 100).filter((b) => !NOT_A_BOOKING.has(String(obj(b)?.status ?? ''))) : null;
  items.push(item('meet_today', '/interviews/meet-bookings',
    bookings ? { count: bookings.length, more: typeof meet?.next_cursor === 'string' && meet.next_cursor !== '' } : null));

  const failed = count(obj(ashby?.backlog)?.operationsFailed);
  items.push(item('ashby_failed', admin ? '/ashby-mission-control' : null, ashby && failed !== null ? { count: failed } : null));

  // Live agents (an enabled Ashby mapping) without a scorecard, or a phone agent without questions.
  if (Array.isArray(roles)) {
    const incomplete: string[] = [];
    let n = 0;
    for (const r of arr(roles)) {
      const role = obj(r);
      if (!role) continue;
      const live = arr(role.ashby_mapping_statuses, 10).includes('enabled');
      if (!live) continue;
      const phoneKind = role.interview_kind === undefined || role.interview_kind === null || role.interview_kind === 'phone';
      const noScorecard = role.active_scorecard_version_id === null || role.active_scorecard_version_id === undefined;
      const noQuestions = phoneKind && arr(role.screening_template, 1).length === 0;
      if (!noScorecard && !noQuestions) continue;
      n += 1;
      const title = agentTitle(role.title) ?? agentTitle(role.agent_name);
      if (title && incomplete.length < ATTENTION_NAMES_MAX) incomplete.push(title);
    }
    items.push(item('agents_incomplete', '/roles', { count: n, names: incomplete }));
  } else {
    items.push(item('agents_incomplete', '/roles', null));
  }

  // The order of ATTENTION_CODES (most urgent first).
  items.sort((a, b) => ATTENTION_CODES.indexOf(a.code) - ATTENTION_CODES.indexOf(b.code));
  const quiet = items.every((i) => i.state === 'ok' && i.count === 0);
  return { day, items, quiet };
}

/** The tool's summary row: codes, states and counts only (no name is ever stored with a tool call). */
export function attentionSummary(a: HikuAttention): Record<string, unknown> {
  return {
    day: a.day,
    quiet: a.quiet,
    items: a.items.map((i) => ({ code: i.code, state: i.state, count: i.count })),
  };
}
