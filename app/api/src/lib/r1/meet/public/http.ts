/** Closed HTTP projections. No exception, request or vendor object may enter a response. */
import type { Response } from 'express';
import type { R1PublicManageAnswer, R1PublicReplay } from './store.js';
import { R1_PUBLIC_CREATE_CODES, R1_PUBLIC_MOVE_CODES, R1_PUBLIC_CANCEL_CODES, R1_PUBLIC_RECONSENT_CODES } from './store.js';
import type { R1PublicSlotGrid } from './slots.js';

export const R1_PUBLIC_PRIVACY_FLOOR_MS = 2000;
export type R1PublicError = 'booking_disabled' | 'temporarily_unavailable' | 'invalid_request' | 'not_found'
  | 'already_booked' | 'slot_unavailable' | 'consent_stale' | 'move_not_allowed' | 'cancel_not_allowed'
  | 'choose_application';
const statuses: Record<R1PublicError, number> = {
  booking_disabled: 503, temporarily_unavailable: 503, invalid_request: 400, not_found: 404,
  already_booked: 409, slot_unavailable: 409, consent_stale: 409, move_not_allowed: 409, cancel_not_allowed: 409,
  choose_application: 409,
};
export interface R1PublicHttpAnswer { readonly status: number; readonly headers: Readonly<Record<string, string>>; readonly body: Readonly<Record<string, unknown>> }
export interface R1PublicTiming { readonly startedAt: number; readonly monotonicNow: () => number; readonly sleep: (ms: number) => Promise<void> }

function answer(status: number, body: Record<string, unknown>, retry = false): R1PublicHttpAnswer {
  const headers: Record<string, string> = { 'Cache-Control': 'no-store' };
  if (retry) headers['Retry-After'] = '60';
  return Object.freeze({ status, headers: Object.freeze(headers), body: Object.freeze(body) });
}
export function r1PublicError(error: R1PublicError, templateVersion?: string): R1PublicHttpAnswer {
  // Runtime callers cannot turn an unknown SQL code into a public error word.
  if (!Object.prototype.hasOwnProperty.call(statuses, error)) return r1PublicError('temporarily_unavailable');
  // Only r1PublicChoose may answer this word (it carries the options).
  if (error === 'choose_application') return r1PublicError('temporarily_unavailable');
  if (error === 'consent_stale') {
    if (typeof templateVersion !== 'string' || templateVersion.length < 1 || templateVersion.length > 64) return r1PublicError('temporarily_unavailable');
    return answer(409, { error, template_version: templateVersion });
  }
  return answer(statuses[error], { error }, error === 'temporarily_unavailable');
}
/**
 * A booking commit whose outcome could not be established: `504 temporarily_unavailable` (no-store,
 * Retry-After 60). The page reads 504 as uncertain and keeps the request_id, so the retry replays a
 * booking that landed. Every definite refusal stays 503.
 */
export function r1PublicUncertain(): R1PublicHttpAnswer {
  return answer(504, { error: 'temporarily_unavailable' }, true);
}
export async function r1PublicPrivacyFloor(timing: R1PublicTiming): Promise<void> {
  const elapsed = timing.monotonicNow() - timing.startedAt;
  if (!Number.isFinite(elapsed) || elapsed < 0) throw new Error('r1_public_clock_invalid');
  const remainder = R1_PUBLIC_PRIVACY_FLOOR_MS - elapsed;
  if (remainder > 0) await timing.sleep(remainder);
}
export async function r1PublicRefuse(error: R1PublicError, timing: R1PublicTiming, templateVersion?: string): Promise<R1PublicHttpAnswer> {
  if (error === 'not_found' || error === 'already_booked') await r1PublicPrivacyFloor(timing);
  return r1PublicError(error, templateVersion);
}
export function sendR1PublicAnswer(res: Response, result: R1PublicHttpAnswer): void {
  for (const [key, value] of Object.entries(result.headers)) res.setHeader(key, value);
  res.status(result.status).json(result.body);
}
/**
 * The choice step (duplicates release): one person, several eligible applications. 409
 * `choose_application` with at most 10 `{ option, title }` in a stable order; `option` is opaque
 * (tokens.ts), `title` the Ashby job title or the mapping's label (the owner accepted that whoever
 * types the email sees them). Answered after the same 2 s floor as a refusal.
 */
export async function r1PublicChoose(options: readonly { option: string; title: string }[], timing: R1PublicTiming): Promise<R1PublicHttpAnswer> {
  if (!Array.isArray(options) || options.length < 2 || options.length > 10
    || !options.every((o) => typeof o?.option === 'string' && /^o1\.[A-Za-z0-9_-]{43}$/.test(o.option)
      && typeof o.title === 'string' && o.title.length >= 1 && o.title.length <= 120)) {
    return r1PublicError('temporarily_unavailable');
  }
  await r1PublicPrivacyFloor(timing);
  return answer(409, { error: 'choose_application',
    options: Object.freeze(options.map((o) => Object.freeze({ option: o.option, title: o.title }))) });
}
export function r1PublicBooked(slot: R1PublicReplay): R1PublicHttpAnswer {
  return answer(201, { status: 'booked', start_at: slot.start_at, end_at: slot.end_at });
}
export function r1PublicMoved(slot: { start_at: string; end_at: string }): R1PublicHttpAnswer {
  return answer(200, { status: 'moved', start_at: slot.start_at, end_at: slot.end_at });
}
export function r1PublicCancelled(): R1PublicHttpAnswer { return answer(200, { status: 'cancelled' }); }
export function r1PublicConsented(): R1PublicHttpAnswer { return answer(200, { status: 'consented' }); }
export function r1PublicSlots(grid: R1PublicSlotGrid, slotMinutes: number, generatedAt: string, gridToken: string): R1PublicHttpAnswer {
  const days = Object.freeze(grid.days.map((day) => Object.freeze({ date: day.date, slots: Object.freeze(day.slots.map((s) =>
    Object.freeze({ start_at: s.startAt, end_at: s.endAt, available: s.available }))) })));
  return answer(200, { timezone: 'Asia/Kolkata', slot_minutes: slotMinutes, generated_at: generatedAt,
    grid_token: gridToken, fully_booked: grid.fullyBooked, days });
}
export function r1PublicManaged(row: Extract<R1PublicManageAnswer, { status: 'ok' }>): R1PublicHttpAnswer {
  return answer(200, { state: ['bot_joining', 'human_present', 'in_call'].includes(row.booking_status) ? 'in_progress' : 'booked',
    start_at: row.start_at, end_at: row.end_at, can_move: row.can_move, can_cancel: row.can_cancel,
    moves_left: row.moves_left, consent_current: row.consent_current });
}

/** Unknown codes mean drift/unavailable; known refusals follow the plan's first-answer table. */
export function r1PublicRefusalCode(operation: 'book' | 'move' | 'cancel' | 'reconsent', code: string): R1PublicError {
  const catalog: readonly string[] = operation === 'book' ? R1_PUBLIC_CREATE_CODES : operation === 'move' ? R1_PUBLIC_MOVE_CODES
    : operation === 'cancel' ? R1_PUBLIC_CANCEL_CODES : R1_PUBLIC_RECONSENT_CODES;
  if (!catalog.includes(code)) return 'temporarily_unavailable';
  if (code === 'not_found') return 'not_found';
  if (code === 'consent_stale') return 'consent_stale';
  if (code === 'consent_incomplete') return 'invalid_request';
  if (operation === 'book') {
    if (code === 'already_booked') return 'already_booked';
    if (['disabled', 'paused', 'role_not_configured', 'consent_template_unavailable', 'created_by_unknown'].includes(code)) return 'temporarily_unavailable';
    if (['capacity_exhausted', 'slot_full', 'day_full', 'in_past', 'slot_too_far'].includes(code)) return 'slot_unavailable';
    return 'not_found';
  }
  if (operation === 'move') return ['slot_full', 'day_full', 'in_past', 'slot_too_far'].includes(code) ? 'slot_unavailable' : 'move_not_allowed';
  return 'cancel_not_allowed';
}
