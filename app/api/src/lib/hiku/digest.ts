/**
 * Ask Hiku, slice S7: the daily digest (design section 7; rulings R2/Q7, R29, R33, R54 and decision
 * D15: no server job reads user-scoped data without that user's token).
 *
 * There is NO scheduler. When the signed-in user opens a chat (the web calls
 * POST /api/hiku/conversations/:id/digest) or sends a message in it, the server MAY add ONE digest to
 * that chat for the IST day, built only from reads made with THAT user's own token in that request:
 *
 *   dialler_halted           GET /api/phone/health   admission.halted            (interviewer+)
 *   appointments_overdue     GET /api/phone/health   appointments.overdue        (same read)
 *   ashby_operations_failed  GET /mission-control/health  backlog.operationsFailed  (interviewer+)
 *   hiku_actions_unresolved  Hiku's own store: this user's confirmed actions with no outcome yet
 *
 * Rules:
 *  - behind HIKU_DIGEST_ENABLED (default off) AND the chat's own opt-in (`digest_opt_in`, unchecked by
 *    default, R2/Q7); only after 09:00 IST (design 7);
 *  - once per chat per IST day across machines: the claim is one conditional UPDATE of
 *    `digest_last_posted_on` (report-store.ts) taken BEFORE any read, so only one machine reads and
 *    posts; the worst case is a claim whose post then fails, which means no digest that day;
 *  - two loopback reads, on a session of their own capped at the per-turn loopback cap; a read that
 *    fails (or is refused, or answers something unreadable) only drops its items: no retry, no error;
 *  - fixed wording with counts (report-messages.ts), a card `{type:'digest', items:[{code, count}]}`
 *    and nothing a person chose (R54); a quiet day (every count zero) posts nothing;
 *  - it never blocks the message path: the message route calls it after answering, and every failure
 *    is swallowed here.
 */

import { randomUUID } from 'node:crypto';
import type { HikuConfig } from './config.js';
import type { HikuEventBus } from './events.js';
import type { HikuReportStore } from './report-store.js';
import { digestBody, HIKU_DIGEST_CODES, type HikuDigestCode } from './report-messages.js';
import { istHour, istToday } from './reports.js';
import { HIKU_READ_ROUTES, type HikuRouteClient, type HikuTurnSession } from './route-client.js';
import type { HikuStore } from './store.js';

/** The digest is prepared only from this IST hour on (design 7: "after 09:00"). */
export const HIKU_DIGEST_FROM_IST_HOUR = 9;

export interface HikuDigestDeps {
  config: Pick<HikuConfig, 'digestEnabled'>;
  routes: Pick<HikuRouteClient, 'openTurn' | 'closeTurn' | 'call'>;
  reports: Pick<HikuReportStore, 'claimDigest'>;
  store: Pick<HikuStore, 'appendMessage' | 'countUnresolvedActions'>;
  events: Pick<HikuEventBus, 'emit'>;
  clock: () => number;
  newId?: () => string;
}

export type HikuDigestOutcome =
  | { posted: true; seq: number; items: Array<{ code: HikuDigestCode; count: number }> }
  | { posted: false; reason: 'switched_off' | 'too_early' | 'not_due' | 'unavailable' | 'nothing_to_report' | 'not_posted' };

type Obj = Record<string, unknown>;

function obj(value: unknown): Obj | null {
  return value && typeof value === 'object' && !Array.isArray(value) ? (value as Obj) : null;
}

function count(value: unknown): number | null {
  return typeof value === 'number' && Number.isInteger(value) && value >= 0 && value <= 1_000_000 ? value : null;
}

/**
 * Prepare today's digest for one chat, as the signed-in user. Never throws: every failure is an
 * outcome. `session` is the request's own (the user's token and address); it is held for these reads
 * only and forgotten before this returns.
 */
export async function prepareDigest(
  deps: HikuDigestDeps,
  input: { conversationId: string; userId: string; session: HikuTurnSession },
): Promise<HikuDigestOutcome> {
  if (!deps.config.digestEnabled) return { posted: false, reason: 'switched_off' };
  const now = deps.clock();
  if (istHour(now) < HIKU_DIGEST_FROM_IST_HOUR) return { posted: false, reason: 'too_early' };
  let claimed: boolean;
  try {
    claimed = await deps.reports.claimDigest({ conversationId: input.conversationId, ownerId: input.userId, todayIst: istToday(now) });
  } catch {
    return { posted: false, reason: 'unavailable' };
  }
  if (!claimed) return { posted: false, reason: 'not_due' };

  const newId = deps.newId ?? randomUUID;
  const sessionId = `digest-${newId()}`;
  const counts = new Map<HikuDigestCode, number>();
  deps.routes.openTurn(sessionId, { ...input.session, userId: input.userId });
  try {
    const read = async (template: string): Promise<Obj | null> => {
      try {
        const r = await deps.routes.call('GET', template, {}, undefined, { turnId: sessionId, userId: input.userId, callId: newId() });
        return r.status === 'ok' ? obj(r.raw) : null;
      } catch {
        return null;
      }
    };
    const phone = await read(HIKU_READ_ROUTES.phoneHealth.template);
    if (phone) {
      if (obj(phone.admission)?.halted === true) counts.set('dialler_halted', 1);
      const overdue = count(obj(phone.appointments)?.overdue);
      if (overdue) counts.set('appointments_overdue', overdue);
    }
    const ashby = await read(HIKU_READ_ROUTES.ashbyHealth.template);
    const failedOps = count(obj(ashby?.backlog)?.operationsFailed);
    if (failedOps) counts.set('ashby_operations_failed', failedOps);
  } finally {
    deps.routes.closeTurn(sessionId);
  }
  try {
    const unresolved = count(await deps.store.countUnresolvedActions(input.userId));
    if (unresolved) counts.set('hiku_actions_unresolved', unresolved);
  } catch {
    // a failed read drops its item only
  }

  const items = HIKU_DIGEST_CODES.filter((code) => counts.has(code)).map((code) => ({ code, count: counts.get(code) as number }));
  if (items.length === 0) return { posted: false, reason: 'nothing_to_report' };
  try {
    const { seq } = await deps.store.appendMessage({
      conversationId: input.conversationId,
      author: 'hiku',
      kind: 'card',
      body: digestBody(items),
      card: { type: 'digest', items: items.map((i) => ({ ...i })) },
      turnId: null,
    });
    deps.events.emit(input.conversationId, { type: 'message', seq });
    return { posted: true, seq, items };
  } catch {
    return { posted: false, reason: 'not_posted' };
  }
}
