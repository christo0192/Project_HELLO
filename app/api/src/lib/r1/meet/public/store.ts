/** Service-role 0143 port. Every answer is closed; all drift/driver/transport errors lose their text. */
import { z } from 'zod';
import type { supabase } from '../../../supabase.js';
import { R1MeetJobError, R1_MEET_DB_ERROR } from '../jobs.js';
import type { R1PublicAgreementRecord } from './agreement.js';
import { r1PublicInstantSchema } from './schemas.js';
import type { R1MeetPublicSlotRules, R1PublicSlotGridInput } from './slots.js';

type Db = typeof supabase;
const uuid = z.string().regex(/^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/i).transform((s) => s.toLowerCase());
const instant = r1PublicInstantSchema.transform((s) => new Date(Date.parse(s)).toISOString());
const integer = (max = 2147483647) => z.number().int().min(0).max(max);
const version = integer(50);
const keyAttempt = integer(20);
const slot = { start_at: instant, end_at: instant };
const orderedSlot = (s: { start_at: string; end_at: string }) => {
  const duration = Date.parse(s.end_at) - Date.parse(s.start_at);
  return duration > 0 && duration <= 86400000; // 0142 chk_r1_meet_bookings_slot, retained by 0143.
};
const closed = <T extends z.ZodRawShape>(shape: T) => z.object(shape).strict();
const invalid = <T extends readonly [string, ...string[]]>(fields: T) => closed({ status: z.literal('invalid_request'), field: z.enum(fields) });
const refused = <T extends readonly [string, ...string[]]>(codes: T) => closed({ status: z.literal('refused'), code: z.enum(codes) });

export const R1_PUBLIC_PRECHECK_CODES = Object.freeze([
  'application_unknown', 'application_terminal', 'mapping_unavailable', 'dsar_hold', 'candidate_ineligible',
  'already_booked', 'r1_completed', 'phone_engagement_active', 'phone_assessment_pending',
  'role_not_configured', 'consent_template_unavailable', 'disabled', 'paused', 'capacity_exhausted',
] as const);
export const R1_PUBLIC_CREATE_CODES = Object.freeze([...R1_PUBLIC_PRECHECK_CODES,
  'created_by_unknown', 'slot_too_far', 'consent_stale', 'consent_incomplete', 'slot_full', 'day_full', 'in_past',
] as const);
export const R1_PUBLIC_MOVE_CODES = Object.freeze(['not_found', 'cutoff_passed', 'moves_exhausted', 'same_slot',
  'booking_dispatched', 'in_past', 'slot_too_far', 'slot_full', 'day_full', 'version_conflict', 'bot_attached', 'round_not_live'] as const);
export const R1_PUBLIC_CANCEL_CODES = Object.freeze(['not_found', 'cutoff_passed', 'booking_dispatched'] as const);
export const R1_PUBLIC_RECONSENT_CODES = Object.freeze(['not_found', 'booking_dispatched', 'consent_stale', 'consent_incomplete'] as const);
export const R1_PUBLIC_INVALID_FIELDS = Object.freeze({
  capacity: ['window', 'now'], precheck: ['candidate_id', 'application_id', 'now'],
  create: ['booking_id', 'request_id', 'candidate_id', 'application_id', 'meet_url', 'slot', 'created_by', 'consent', 'seats', 'day_limit', 'profile', 'grace', 'now'],
  manageRead: ['digest', 'cutoff', 'max_moves', 'now'],
  move: ['booking_id', 'digest', 'version', 'slot', 'seats', 'day_limit', 'max_moves', 'cutoff', 'grace', 'now'],
  cancel: ['digest', 'withdraw_consent', 'cutoff', 'now'], reconsent: ['digest', 'consent', 'now'],
  throttleHit: ['keys', 'limits', 'window', 'now'],
} as const);

const date = z.string().regex(/^\d{4}-\d{2}-\d{2}$/).refine((s) => {
  const ms = Date.parse(`${s}T00:00:00Z`);
  return Number.isFinite(ms) && new Date(ms).toISOString().slice(0, 10) === s;
});
const capacitySchema = z.union([
  closed({ status: z.literal('ok'), enabled: z.boolean(), paused: z.boolean(), admits: z.boolean(),
    effective_concurrency: z.number().int().min(1).max(15),
    intervals: z.array(closed(slot).refine(orderedSlot)),
    day_counts: z.array(closed({ ist_date: date, total: integer(), public: integer() }).refine((d) => d.public <= d.total)).max(16)
      .refine((days) => new Set(days.map((d) => d.ist_date)).size === days.length),
  }), invalid(R1_PUBLIC_INVALID_FIELDS.capacity),
]);
const precheckSchema = z.union([closed({ status: z.literal('eligible') }), refused(R1_PUBLIC_PRECHECK_CODES), invalid(R1_PUBLIC_INVALID_FIELDS.precheck)]);
const replaySchema = closed({ booking_id: uuid, ...slot }).refine(orderedSlot);
const createSchema = z.union([
  closed({ status: z.literal('booked'), result: z.enum(['created', 'relinked']), booking_id: uuid, round_id: uuid,
    candidate_id: uuid, ...slot, version, key_attempt: keyAttempt, round_expires_at: instant }).refine(orderedSlot)
    .refine((s) => Date.parse(s.round_expires_at) > Date.parse(s.end_at)),
  closed({ status: z.literal('replayed'), booking_id: uuid, ...slot }).refine(orderedSlot),
  refused(R1_PUBLIC_CREATE_CODES), invalid(R1_PUBLIC_INVALID_FIELDS.create),
]);
const manageSchema = z.union([
  closed({ status: z.literal('ok'), booking_id: uuid,
    booking_status: z.enum(['pending', 'blocked', 'bot_scheduled', 'bot_joining', 'human_present', 'in_call']),
    version, has_bot: z.boolean(), ...slot, can_move: z.boolean(), can_cancel: z.boolean(), moves_left: integer(10), consent_current: z.boolean(),
  }).refine(orderedSlot), closed({ status: z.literal('not_found') }), invalid(R1_PUBLIC_INVALID_FIELDS.manageRead),
]);
const moveSchema = z.union([
  closed({ status: z.literal('moved'), booking_id: uuid, ...slot, version, key_attempt: keyAttempt, move_count: z.number().int().min(1).max(10) }).refine(orderedSlot),
  refused(R1_PUBLIC_MOVE_CODES), invalid(R1_PUBLIC_INVALID_FIELDS.move),
]);
const cancelSchema = z.union([closed({ status: z.literal('cancelled'), booking_id: uuid }),
  closed({ status: z.literal('already_cancelled') }), refused(R1_PUBLIC_CANCEL_CODES), invalid(R1_PUBLIC_INVALID_FIELDS.cancel)]);
const reconsentSchema = z.union([closed({ status: z.literal('ok') }), refused(R1_PUBLIC_RECONSENT_CODES), invalid(R1_PUBLIC_INVALID_FIELDS.reconsent)]);
export type R1PublicCapacityAnswer = z.infer<typeof capacitySchema>;
export type R1PublicCreateAnswer = z.infer<typeof createSchema>;
export type R1PublicManageAnswer = z.infer<typeof manageSchema>;
export type R1PublicReplay = z.infer<typeof replaySchema>;
export type R1PublicPrecheckAnswer = z.infer<typeof precheckSchema>;
export type R1PublicMoveAnswer = z.infer<typeof moveSchema>;
export type R1PublicCancelAnswer = z.infer<typeof cancelSchema>;
export type R1PublicReconsentAnswer = z.infer<typeof reconsentSchema>;

export interface R1PublicConsentProof {
  readonly template_version: string; readonly consents: readonly string[]; readonly in_india: boolean;
  readonly ip_prefix: string | null; readonly user_agent: string | null;
  /** The single-checkbox form only (agreement.ts, migration 0163); absent on the five-box form. */
  readonly agreement?: R1PublicAgreementRecord;
}
interface Now { readonly nowIso: string }
interface Limits { readonly slotSeats: number; readonly publicDayLimit: number; readonly botDayLimit: number }
interface SlotInput { readonly startAt: string; readonly endAt: string }
export interface R1PublicCreateInput extends Now, Limits, SlotInput {
  readonly bookingId: string; readonly requestId: string; readonly candidateId: string; readonly applicationId: string;
  readonly meetUrl: string; readonly createdBy: string; readonly consent: R1PublicConsentProof;
  readonly objectiveProfile: string; readonly expiryGraceSec: number;
}
export interface R1PublicMoveInput extends Now, Limits, SlotInput {
  readonly bookingId: string; readonly digest: string; readonly expectedVersion: number;
  readonly maxMoves: number; readonly cutoffSec: number; readonly expiryGraceSec: number;
}
const dbError = () => new R1MeetJobError(R1_MEET_DB_ERROR);
function freeze<T>(value: T): T {
  if (value && typeof value === 'object') { Object.values(value).forEach(freeze); Object.freeze(value); }
  return value;
}
function read<T>(schema: z.ZodType<T>, value: unknown): T {
  try {
    if (value === null || typeof value !== 'object' || Array.isArray(value)
      || ![Object.prototype, null].includes(Object.getPrototypeOf(value))) throw dbError();
    const parsed = schema.safeParse(value);
    if (!parsed.success) throw dbError();
    return freeze(parsed.data);
  } catch { throw dbError(); }
}
async function run(query: () => PromiseLike<{ data: unknown; error: unknown }>): Promise<unknown> {
  try {
    const answer = await query();
    if (!answer || typeof answer !== 'object' || answer.error) throw dbError();
    return answer.data;
  } catch { throw dbError(); }
}
function proof(p: R1PublicConsentProof) {
  return { template_version: p.template_version, consents: [...p.consents], in_india: p.in_india, ip_prefix: p.ip_prefix, user_agent: p.user_agent,
    ...(p.agreement ? { agreement: { form: p.agreement.form, version: p.agreement.version, id: p.agreement.id, text: p.agreement.text,
      items: p.agreement.items.map((item) => ({ type: item.type, label: item.label })) } } : {}) };
}
export const R1_PUBLIC_REPLAY_COLUMNS = 'id, start_at, end_at';

export function createR1MeetPublicStore(db: Db) {
  const rpc = async <T>(name: string, args: Record<string, unknown>, schema: z.ZodType<T>): Promise<T> => read(schema, await run(() => db.rpc(name, args)));
  const reconcile = async (column: 'id' | 'public_request_id', value: string): Promise<R1PublicReplay | null> => {
    const row = await run(() => db.from('r1_meet_bookings').select(R1_PUBLIC_REPLAY_COLUMNS).eq('source', 'public_page').eq(column, value).maybeSingle());
    if (row === null) return null;
    const parsed = read(closed({ id: uuid, ...slot }).refine(orderedSlot), row);
    return freeze({ booking_id: parsed.id, start_at: parsed.start_at, end_at: parsed.end_at });
  };
  return Object.freeze({
    capacity: (i: Now & { from: string; to: string }) => rpc('r1_meet_public_capacity', { p_from: i.from, p_to: i.to, p_now: i.nowIso }, capacitySchema),
    precheck: (i: Now & { candidateId: string; applicationId: string }) => rpc('r1_meet_public_precheck', { p_candidate_id: i.candidateId, p_ashby_application_id: i.applicationId, p_now: i.nowIso }, precheckSchema),
    create: (i: R1PublicCreateInput) => rpc('r1_meet_create_round_from_public', {
      p_booking_id: i.bookingId, p_public_request_id: i.requestId, p_candidate_id: i.candidateId,
      p_ashby_application_id: i.applicationId, p_meet_url: i.meetUrl, p_start_at: i.startAt, p_end_at: i.endAt,
      p_created_by: i.createdBy, p_consent: proof(i.consent), p_slot_seats: i.slotSeats,
      p_public_day_limit: i.publicDayLimit, p_bot_day_limit: i.botDayLimit, p_objective_profile: i.objectiveProfile,
      p_expiry_grace_sec: i.expiryGraceSec, p_now: i.nowIso,
    }, createSchema),
    replay: (requestId: string) => reconcile('public_request_id', requestId),
    reconcileBooking: (bookingId: string) => reconcile('id', bookingId),
    manageRead: (i: Now & { digest: string; cutoffSec: number; maxMoves: number }) => rpc('r1_meet_public_manage_read', {
      p_digest: i.digest, p_cutoff_sec: i.cutoffSec, p_max_moves: i.maxMoves, p_now: i.nowIso,
    }, manageSchema),
    move: (i: R1PublicMoveInput) => rpc('r1_meet_public_move_booking', {
      p_booking_id: i.bookingId, p_digest: i.digest, p_expected_version: i.expectedVersion,
      p_start_at: i.startAt, p_end_at: i.endAt, p_slot_seats: i.slotSeats, p_public_day_limit: i.publicDayLimit,
      p_bot_day_limit: i.botDayLimit, p_max_moves: i.maxMoves, p_cutoff_sec: i.cutoffSec,
      p_expiry_grace_sec: i.expiryGraceSec, p_now: i.nowIso,
    }, moveSchema),
    cancel: (i: Now & { digest: string; withdrawConsent: boolean; cutoffSec: number }) => rpc('r1_meet_public_cancel_booking', {
      p_digest: i.digest, p_withdraw_consent: i.withdrawConsent, p_cutoff_sec: i.cutoffSec, p_now: i.nowIso,
    }, cancelSchema),
    reconsent: (i: Now & { digest: string; consent: R1PublicConsentProof }) => rpc('r1_meet_public_reconsent', {
      p_digest: i.digest, p_consent: proof(i.consent), p_now: i.nowIso,
    }, reconsentSchema),
    throttleHit: (i: Now & { keys: readonly string[]; limits: readonly number[]; windowSec: number }) => rpc('r1_meet_public_throttle_hit', {
      p_keys: [...i.keys], p_limits: [...i.limits], p_window_sec: i.windowSec, p_now: i.nowIso,
    }, z.union([closed({ status: z.literal('ok'), over: z.array(integer(7)).max(i.keys.length)
      .refine((indexes) => indexes.every((n, pos) => n < i.keys.length && (pos === 0 || indexes[pos - 1]! < n))) }), invalid(R1_PUBLIC_INVALID_FIELDS.throttleHit)])),
  });
}
export type R1MeetPublicStore = ReturnType<typeof createR1MeetPublicStore>;

/** The ONLY capacity-to-grid mapping. Counts/instants have already passed the strict RPC reader. */
export function r1PublicCapacityGridInput(answer: R1PublicCapacityAnswer, input: { nowMs: number; rules: R1MeetPublicSlotRules; dailyBotCap: number }): R1PublicSlotGridInput {
  const parsed = read(capacitySchema, answer);
  if (parsed.status !== 'ok') throw dbError();
  const dayCounts: Record<string, { total: number; public: number }> = Object.create(null);
  for (const day of parsed.day_counts) dayCounts[day.ist_date] = { total: day.total, public: day.public };
  return freeze({ nowMs: input.nowMs, rules: input.rules, dailyBotCap: input.dailyBotCap, admits: parsed.admits,
    effectiveConcurrency: parsed.effective_concurrency,
    intervals: parsed.intervals.map((s) => ({ startAt: s.start_at, endAt: s.end_at })), dayCounts });
}
