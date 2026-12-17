/**
 * whatsapp/lexy-sender.ts: Lexy's part of the sender pass (M052, design 4.5, 4.6, 5.3).
 *
 *   - lexyBookingState: whether the public booking page (/book) is open, its URL (the link Lexy's code
 *     inserts) and the R1-stage rule, read from the same configuration /book reads. Never throws.
 *   - planLexy: queue Lexy's reminders and invites (whatsapp_lexy_plan) within the shared cap, after
 *     Christy's plan.
 *   - sendLexyFirstMessage: the Ashby pre-flight, then the template (invite or reminder).
 *
 * Nothing here changes Christy's rules: her planner only receives the total less today's Lexy
 * messages. Logs carry codes and counts only.
 */
import { getR1Config } from '../../lib/r1/config.js';
import { getR1MeetConfig, getR1MeetPublicConfig, r1MeetPublicActive } from '../../lib/r1/meet/config.js';
import type { WhatsappClient, SendResult } from './client.js';
import type { WhatsappConfig } from './config.js';
import type { LexyPreflightResult } from './lexy-preflight.js';
import type { ClaimedMessage, Json, LexyStore } from './store.js';

export interface LexyBooking {
  /** R1, Meet and the public booking flag are all on (r1MeetPublicActive). */
  publicOn: boolean;
  /** `<first WEB_ORIGIN>/book` while on; null otherwise. */
  bookUrl: string | null;
  /** R1_MEET_PUBLIC_REQUIRE_R1_STAGE, as /book applies it. */
  requireR1Stage: boolean;
}

const BOOKING_OFF: LexyBooking = Object.freeze({ publicOn: false, bookUrl: null, requireR1Stage: false });

/** The public booking state, read per call from the environment (the same readers as /book). */
export function lexyBookingState(): LexyBooking {
  try {
    const pub = getR1MeetPublicConfig();
    if (pub.status !== 'on' || !r1MeetPublicActive(getR1Config(), getR1MeetConfig(), pub)) return BOOKING_OFF;
    return { publicOn: true, bookUrl: pub.bookPageUrl, requireR1Stage: pub.requireR1Stage };
  } catch {
    return BOOKING_OFF;
  }
}

export interface LexySenderDeps {
  store: LexyStore;
  /** Lexy's first messages may be planned (WHATSAPP_ENABLED and a sender). */
  active: () => boolean;
  booking: () => LexyBooking;
  /** The Ashby pre-flight (lexy-preflight.ts); null when no Ashby key is configured. */
  preflight: ((ashbyApplicationId: string | null | undefined) => Promise<LexyPreflightResult>) | null;
}

export const LEXY_PLAN_LIMIT = 20;

export const isLexyFirst = (purpose: string): purpose is 'lexy_invite' | 'lexy_reminder' =>
  purpose === 'lexy_invite' || purpose === 'lexy_reminder';

/** Queue Lexy's first messages for this tick. */
export async function planLexy(lexy: LexySenderDeps, config: WhatsappConfig, booking: LexyBooking, now: string): Promise<Json> {
  return lexy.store.plan(
    now,
    config.dailyCap,
    config.christyReserve,
    config.lexyDailyCap,
    LEXY_PLAN_LIMIT,
    booking.publicOn,
    config.templateLexyReminder !== null,
  );
}

export type LexyFirstOutcome =
  | { kind: 'sent'; result: SendResult }
  | { kind: 'refused'; code: string }
  | { kind: 'retry'; code: string };

/** The pre-flight, then the template. A refusal or "Ashby down" sends nothing. */
export async function sendLexyFirstMessage(
  lexy: LexySenderDeps,
  client: WhatsappClient,
  m: ClaimedMessage & { purpose: 'lexy_invite' | 'lexy_reminder' },
  firstName: string,
): Promise<LexyFirstOutcome> {
  if (lexy.preflight === null) return { kind: 'retry', code: 'ashby_not_configured' };
  const check = await lexy.preflight(m.ashby_application_id);
  if (!check.ok) {
    const code = check.code.replace(/[^a-z0-9_]/g, '_').slice(0, 48) || 'preflight';
    return check.kind === 'refused' ? { kind: 'refused', code } : { kind: 'retry', code };
  }
  const to = typeof m.phone_e164 === 'string' ? m.phone_e164 : '';
  return { kind: 'sent', result: await client.sendTemplate(to, m.purpose, m.thread_id, firstName, m.job_title) };
}
