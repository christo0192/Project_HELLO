/** Digest-only public commands. SQL owns all mutations; S05 owns every calendar send. */
import type { z } from 'zod';
import { minimizeIp } from '../../../audit.js';
import type { supabase } from '../../../supabase.js';
import type { R1MeetPublicConfig } from '../config.js';
import { r1MeetJobs, type R1MeetJobSpec } from '../jobs.js';
import { releaseRecallBot, type R1MeetLog, type R1MeetReleasePort } from '../recall-actions.js';
import { createR1MeetStore } from '../runtime-store.js';
import { loadR1PublicUsableTemplate } from './consent-template.js';
import { r1PublicCancelled, r1PublicConsented, r1PublicError, r1PublicManaged, r1PublicMoved,
  r1PublicRefusalCode, r1PublicRefuse, type R1PublicHttpAnswer, type R1PublicTiming } from './http.js';
import { bindR1PublicDbDeadline } from './match-facts-store.js';
import { readR1PublicBody, r1PublicCancelSchema, r1PublicManageSchema, r1PublicMoveSchema, r1PublicReconsentSchema } from './schemas.js';
import { loadR1PublicSlotSnapshot } from './slots-service.js';
import { buildR1PublicSlotGrid, findR1PublicSlot, r1PublicSlotWindow, R1_PUBLIC_EXPIRY_GRACE_SEC,
  type R1PublicSlotGridInput } from './slots.js';
import { createR1MeetPublicStore, type R1MeetPublicStore, type R1PublicManageAnswer } from './store.js';
import { r1MeetManageTokenDigest, r1MeetPublicKeysConfigured, r1MeetThrottleDigest, verifyR1MeetGridToken } from './tokens.js';

export const R1_PUBLIC_MANAGE_BUDGET_MS = 20000;
export interface R1PublicManageDeps extends Omit<R1PublicTiming, 'startedAt'> {
  readonly db: typeof supabase;
  readonly config: Extract<R1MeetPublicConfig, { status: 'on' }>;
  readonly active: () => boolean; readonly now: () => number; readonly log: R1MeetLog;
  readonly source?: NodeJS.ProcessEnv;
  /** Release-only port. No HTTP command creates a bot or constructs the runtime lane. */
  readonly recall?: R1MeetReleasePort;
  /** Existing queue adapter forwards the spec's payload, dedupKey and maxAttempts unchanged. */
  readonly enqueue: (spec: R1MeetJobSpec) => Promise<void>;
}
export interface R1PublicManageRequest {
  readonly body: unknown; readonly startedAt: number;
  readonly ip?: string; readonly userAgent?: string | null;
}
type Managed = Extract<R1PublicManageAnswer, { status: 'ok' }>;
interface Context {
  readonly db: typeof supabase; readonly store: R1MeetPublicStore; readonly digest: string;
  readonly check: () => void; readonly nowIso: () => string;
  readonly refuse: (error: Parameters<typeof r1PublicRefuse>[0]) => Promise<R1PublicHttpAnswer>;
  readonly map: (operation: 'move' | 'cancel' | 'reconsent', result: { status: 'refused'; code: string } | { status: 'invalid_request' }) => Promise<R1PublicHttpAnswer>;
}
function alert(deps: R1PublicManageDeps, type: string): void {
  try { deps.log.error({ error_category: 'r1_meet_public_setup_error', error_type: type }); } catch { /* closed metadata only */ }
}

/** One common digest bucket for read, move, cancel and re-consent, before any state read. */
async function command<T extends { token: string }>(deps: R1PublicManageDeps, request: R1PublicManageRequest,
  schema: z.ZodType<T>, run: (context: Context, body: T) => Promise<R1PublicHttpAnswer>): Promise<R1PublicHttpAnswer> {
  if (!deps.active()) return r1PublicError('booking_disabled');
  const body = readR1PublicBody(schema, request.body);
  if (!body) return r1PublicError('invalid_request');
  if (!r1MeetPublicKeysConfigured(deps.source)) return r1PublicError('temporarily_unavailable');
  const digest = r1MeetManageTokenDigest(body.token, deps.source);
  const key = digest && r1MeetThrottleDigest('manage', digest, deps.source);
  if (!digest || !key) return r1PublicError('temporarily_unavailable');
  let bound: ReturnType<typeof bindR1PublicDbDeadline> | undefined;
  try {
    bound = bindR1PublicDbDeadline(deps.db, { active: deps.active, monotonicNow: deps.monotonicNow,
      deadlineAt: request.startedAt + R1_PUBLIC_MANAGE_BUDGET_MS });
    const { db, check } = bound, store = createR1MeetPublicStore(db);
    const nowIso = () => new Date(deps.now()).toISOString();
    const refuse: Context['refuse'] = (error) => r1PublicRefuse(error, { startedAt: request.startedAt,
      monotonicNow: deps.monotonicNow, sleep: deps.sleep });
    const map: Context['map'] = async (operation, result) => {
      if (result.status === 'invalid_request') { alert(deps, 'manage_rpc_invalid'); return r1PublicError('temporarily_unavailable'); }
      const error = r1PublicRefusalCode(operation, result.code);
      if (error === 'consent_stale') {
        check();
        const template = await loadR1PublicUsableTemplate(db);
        return template ? r1PublicError('consent_stale', template.version) : r1PublicError('temporarily_unavailable');
      }
      return refuse(error);
    };
    check();
    const throttle = await store.throttleHit({ keys: [key], limits: [10], windowSec: 3600, nowIso: nowIso() });
    if (throttle.status !== 'ok' || throttle.over.length) return r1PublicError('temporarily_unavailable');
    check();
    return await run({ db, store, digest, check, nowIso, refuse, map }, body);
  } catch { return r1PublicError('temporarily_unavailable'); }
  finally { bound?.dispose(); }
}
function readManaged(deps: R1PublicManageDeps, c: Context) {
  c.check();
  return c.store.manageRead({ digest: c.digest, cutoffSec: deps.config.manageCutoffMinutes * 60,
    maxMoves: deps.config.maxMoves, nowIso: c.nowIso() });
}

export function readR1PublicManage(deps: R1PublicManageDeps, request: R1PublicManageRequest): Promise<R1PublicHttpAnswer> {
  return command(deps, request, r1PublicManageSchema, async (c) => {
    const row = await readManaged(deps, c);
    if (row.status === 'not_found') return c.refuse('not_found');
    if (row.status !== 'ok') { alert(deps, 'manage_rpc_invalid'); return r1PublicError('temporarily_unavailable'); }
    return r1PublicManaged(row);
  });
}

/** Remove ONE matching interval and only its represented old-day contribution. Keep admits=false. */
function withoutOwnSlot(input: R1PublicSlotGridInput, row: Managed): R1PublicSlotGridInput {
  const start = Date.parse(row.start_at), end = Date.parse(row.end_at);
  const window = r1PublicSlotWindow(input.nowMs, input.rules);
  const represented = start < Date.parse(window.toIso) && end > Date.parse(window.fromIso);
  const intervals = [...input.intervals];
  const index = intervals.findIndex((s) => Date.parse(s.startAt) === start && Date.parse(s.endAt) === end);
  if (represented && index < 0) throw new Error('r1_public_own_interval_missing');
  if (index >= 0) intervals.splice(index, 1);
  const dayCounts = { ...input.dayCounts };
  if (start >= Date.parse(window.fromIso) && start < Date.parse(window.toIso)) {
    const date = new Date(start + 330 * 60000).toISOString().slice(0, 10), count = dayCounts[date];
    if (!count || count.public < 1 || count.total < 1) throw new Error('r1_public_own_day_missing');
    dayCounts[date] = { public: count.public - 1, total: count.total - 1 };
  }
  return { ...input, intervals, dayCounts };
}

export function moveR1PublicBooking(deps: R1PublicManageDeps, request: R1PublicManageRequest): Promise<R1PublicHttpAnswer> {
  return command(deps, request, r1PublicMoveSchema, async (c, body) => {
    const gridToken = verifyR1MeetGridToken(body.grid_token, deps.now(), deps.source);
    if (gridToken !== 'ok') return c.refuse(gridToken);
    const row = await readManaged(deps, c);
    if (row.status === 'not_found') return c.refuse('not_found');
    if (row.status !== 'ok') { alert(deps, 'manage_rpc_invalid'); return r1PublicError('temporarily_unavailable'); }
    if (!row.can_move || Date.parse(body.slot_start) === Date.parse(row.start_at)) return r1PublicError('move_not_allowed');
    const { input } = await loadR1PublicSlotSnapshot({ store: c.store, config: deps.config, now: deps.now, check: c.check });
    const grid = buildR1PublicSlotGrid(withoutOwnSlot(input, row));
    const slot = findR1PublicSlot(grid, body.slot_start);
    if (!slot?.available) return r1PublicError('slot_unavailable');
    let version = row.version, recoveryOwed = false;
    try {
      if (row.has_bot) {
        c.check();
        const runtime = createR1MeetStore(c.db), booking = await runtime.getBooking(row.booking_id);
        if (!booking || booking.source !== 'public_page' || booking.status !== row.booking_status
          || !['pending', 'blocked', 'bot_scheduled'].includes(booking.status) || booking.version !== row.version
          || booking.startAt !== row.start_at || booking.endAt !== row.end_at || !booking.recallBotId) return r1PublicError('move_not_allowed');
        if (!deps.recall) return r1PublicError('temporarily_unavailable');
        c.check();
        const released = await releaseRecallBot({
          async getBot(id) { c.check(); const bot = await deps.recall!.getBot(id); c.check(); return bot; },
          async deleteScheduledBot(id) {
            c.check();
            // A transport-lost DELETE may already have removed the bot. Recovery is safe for the
            // current persisted booking even if the delete did not land; never assume rollback.
            recoveryOwed = true;
            return deps.recall!.deleteScheduledBot(id);
          },
          async leaveCall() { throw new Error('r1_public_release_dispatched'); },
        }, booking.recallBotId, 'undispatched_only');
        if (released === 'dispatched') { recoveryOwed = false; return r1PublicError('move_not_allowed'); }
        if (released === 'retry') return r1PublicError('temporarily_unavailable');
        // From here a lost reply, CAS refusal, flag change or deadline must still recover the bot.
        recoveryOwed = true;
        c.check();
        const replaced = await runtime.setBot({ bookingId: booking.id, action: 'replace', expectedVersion: booking.version,
          expectedKeyAttempt: booking.keyAttempt, nowIso: c.nowIso() });
        if (replaced.status !== 'ok') {
          if (!['not_found', 'not_allowed', 'version_conflict', 'version_exhausted'].includes(replaced.status)) {
            alert(deps, 'manage_replace_invalid'); return r1PublicError('temporarily_unavailable');
          }
          return r1PublicError('move_not_allowed');
        }
        if (replaced.bookingId !== booking.id || replaced.version !== booking.version + 1
          || replaced.keyAttempt !== 0 || replaced.bookingStatus !== 'pending') throw new Error('r1_public_replace_inconsistent');
        version = replaced.version;
      }
      c.check();
      const result = await c.store.move({ bookingId: row.booking_id, digest: c.digest, expectedVersion: version,
        startAt: slot.startAt, endAt: slot.endAt, slotSeats: grid.seats, publicDayLimit: grid.publicDayLimit,
        botDayLimit: grid.botDayLimit, maxMoves: deps.config.maxMoves, cutoffSec: deps.config.manageCutoffMinutes * 60,
        expiryGraceSec: R1_PUBLIC_EXPIRY_GRACE_SEC, nowIso: c.nowIso() });
      if (result.status !== 'moved') return await c.map('move', result);
      if (result.booking_id !== row.booking_id || result.start_at !== slot.startAt || result.end_at !== slot.endAt) throw new Error('r1_public_move_inconsistent');
      recoveryOwed = false; // SQL alone queued ensure_bot and calendar_sync for the winning slot.
      return r1PublicMoved(result);
    } finally {
      if (recoveryOwed) {
        // Existing persisted work must recover even after the public flag/deadline closes admission.
        try { await deps.enqueue(r1MeetJobs.ensureBot(row.booking_id)); }
        catch { alert(deps, 'manage_recovery_enqueue'); throw new Error('r1_public_recovery_unavailable'); }
      }
    }
  });
}

export function cancelR1PublicBooking(deps: R1PublicManageDeps, request: R1PublicManageRequest): Promise<R1PublicHttpAnswer> {
  return command(deps, request, r1PublicCancelSchema, async (c, body) => {
    // No manage_read gate: SQL's already_cancelled replay is deliberately hidden by that read.
    c.check();
    const result = await c.store.cancel({ digest: c.digest, withdrawConsent: body.withdraw_consent,
      cutoffSec: deps.config.manageCutoffMinutes * 60, nowIso: c.nowIso() });
    return result.status === 'cancelled' || result.status === 'already_cancelled' ? r1PublicCancelled() : c.map('cancel', result);
  });
}

export function reconsentR1PublicBooking(deps: R1PublicManageDeps, request: R1PublicManageRequest): Promise<R1PublicHttpAnswer> {
  return command(deps, request, r1PublicReconsentSchema, async (c, body) => {
    c.check();
    const template = await loadR1PublicUsableTemplate(c.db);
    if (!template) return r1PublicError('temporarily_unavailable');
    if (body.consent.template_version !== template.version) return r1PublicError('consent_stale', template.version);
    if (!body.consent.in_india || !template.required_consents.every((key) => body.consent.consents.includes(key))) return r1PublicError('invalid_request');
    c.check();
    const result = await c.store.reconsent({ digest: c.digest, nowIso: c.nowIso(), consent: {
      template_version: template.version, consents: body.consent.consents, in_india: true,
      ip_prefix: minimizeIp(request.ip ?? '') ?? null, user_agent: request.userAgent?.slice(0, 256) || null,
    } });
    return result.status === 'ok' ? r1PublicConsented() : c.map('reconsent', result);
  });
}
