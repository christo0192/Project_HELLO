/**
 * Digest-only public commands (unmounted). SQL owns every booking, consent and outbox write; S05
 * owns every calendar send. Move is the only command that touches Recall, and only through the
 * release port (one GET, then DELETE of an undispatched bot): it never creates a bot, never leaves a
 * call and never builds the runtime lane. A bot Recall has removed is always followed by the
 * replace CAS, even after the request budget or the public flag closed, so the booking can never
 * keep naming a deleted bot; the existing ensure_bot job then converges from the persisted row.
 */
import type { z } from 'zod';
import { isRecallError } from '../../../../integrations/recall/errors.js';
import { minimizeIp } from '../../../audit.js';
import type { supabase } from '../../../supabase.js';
import type { R1MeetPublicConfig } from '../config.js';
import { R1_MEET_MAX_VERSION, r1MeetJobs, type R1MeetJobSpec } from '../jobs.js';
import { r1MeetBotEnded, releaseRecallBot, type R1MeetLog, type R1MeetReleasePort } from '../recall-actions.js';
import { createR1MeetStore, type R1MeetBooking } from '../runtime-store.js';
import { checkR1PublicAgreement } from './agreement.js';
import { loadR1PublicUsableTemplate } from './consent-template.js';
import { r1PublicCancelled, r1PublicConsented, r1PublicError, r1PublicManaged, r1PublicMoved,
  r1PublicRefusalCode, r1PublicRefuse, type R1PublicHttpAnswer, type R1PublicTiming } from './http.js';
import { bindR1PublicDbDeadline } from './match-facts-store.js';
import { readR1PublicBody, r1PublicCancelSchema, r1PublicManageSchema, r1PublicMoveSchema, r1PublicReconsentSchema } from './schemas.js';
import { loadR1PublicSlotSnapshot } from './slots-service.js';
import { buildR1PublicSlotGrid, findR1PublicSlot, r1PublicSlotWindow, R1_PUBLIC_EXPIRY_GRACE_SEC,
  type R1PublicSlotGridInput } from './slots.js';
import { createR1MeetPublicStore, type R1MeetPublicStore, type R1PublicManageAnswer } from './store.js';
import { r1MeetManageTokenDigest, r1MeetPublicKeysConfigured, r1MeetThrottleDigest, verifyR1MeetGridToken,
  R1_MEET_MANAGE_IP_LIMIT } from './tokens.js';

export const R1_PUBLIC_MANAGE_BUDGET_MS = 20000;
/** Separate bounded allowance for repairing a booking whose bot Recall removed (or may have). */
export const R1_PUBLIC_MANAGE_RECOVERY_MS = 5000;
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

/**
 * Two durable buckets for read, move, cancel and re-consent, before any state read: the client IP
 * first and alone (`manage_ip`, 30 an hour; over it, nothing else is written or read, so random
 * well-formed tokens from one source stop costing rows and reads: S06 fix round, S06-DRK-3), then
 * the token digest's common bucket (10 an hour).
 */
async function command<T extends { token: string }>(deps: R1PublicManageDeps, request: R1PublicManageRequest,
  schema: z.ZodType<T>, run: (context: Context, body: T) => Promise<R1PublicHttpAnswer>): Promise<R1PublicHttpAnswer> {
  if (!deps.active()) return r1PublicError('booking_disabled');
  const body = readR1PublicBody(schema, request.body);
  if (!body) return r1PublicError('invalid_request');
  if (!r1MeetPublicKeysConfigured(deps.source)) return r1PublicError('temporarily_unavailable');
  const digest = r1MeetManageTokenDigest(body.token, deps.source);
  const key = digest && r1MeetThrottleDigest('manage', digest, deps.source);
  if (!digest || !key) return r1PublicError('temporarily_unavailable');
  const ipKey = typeof request.ip === 'string' ? r1MeetThrottleDigest('manage_ip', request.ip, deps.source) : null;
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
    const hit = async (bucket: string, limit: number): Promise<boolean> => {
      check();
      const answer = await store.throttleHit({ keys: [bucket], limits: [limit], windowSec: 3600, nowIso: nowIso() });
      return answer.status === 'ok' && answer.over.length === 0;
    };
    if (ipKey !== null && !await hit(ipKey, R1_MEET_MANAGE_IP_LIMIT)) return r1PublicError('temporarily_unavailable');
    if (!await hit(key, 10)) return r1PublicError('temporarily_unavailable');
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

/** What Recall did with the held bot: untouched, possibly removed (a lost DELETE reply) or removed. */
type HeldRelease = 'kept' | 'unknown' | 'removed';
/** The replace CAS: never sent, answered (ok or a closed refusal), or its effect unknown. */
type HeldReplace = 'none' | 'answered' | 'unknown';
interface HeldBot { readonly booking: R1MeetBooking; readonly botId: string; release: HeldRelease; replace: HeldReplace }

function sameBooking(booking: R1MeetBooking | null, row: Managed): booking is R1MeetBooking {
  return booking !== null && booking.id === row.booking_id && booking.source === 'public_page'
    && booking.status === row.booking_status && ['pending', 'blocked', 'bot_scheduled'].includes(booking.status)
    && booking.version === row.version && booking.startAt === row.start_at && booking.endAt === row.end_at;
}

/**
 * No move committed after Recall was asked to remove the held bot. In its own bounded allowance
 * (it ignores a closed flag or request budget: this repairs persisted work), and IDs only:
 *  - a lost DELETE reply gets ONE confirming GET: gone or ended means removed; a bot Recall still
 *    has keeps its booking unchanged (nothing to repair); an unreadable answer stays uncertain and
 *    alerts (the candidate's retry with the same token re-reads the bot);
 *  - removed with the replace never answered (not sent, thrown, malformed): re-read the booking and,
 *    only while it still names the removed bot at the same generation, send the single replace CAS;
 *  - then enqueue the existing ensure_bot job, which creates the next bot from the persisted row.
 * A recovery failure throws, so the caller answers 503 with a closed setup_error line.
 */
async function recoverHeldBot(deps: R1PublicManageDeps, recall: R1MeetReleasePort, held: HeldBot): Promise<void> {
  let recovery: ReturnType<typeof bindR1PublicDbDeadline> | undefined;
  let step = 'manage_recovery_failed';
  try {
    if (held.replace !== 'answered') {
      recovery = bindR1PublicDbDeadline(deps.db, { monotonicNow: deps.monotonicNow,
        deadlineAt: deps.monotonicNow() + R1_PUBLIC_MANAGE_RECOVERY_MS });
      if (held.release === 'unknown') {
        let removed: boolean;
        try { removed = r1MeetBotEnded(await recall.getBot(held.botId)); }
        catch (error) {
          if (!isRecallError(error) || error.category !== 'not_found') { alert(deps, 'manage_release_uncertain'); return; }
          removed = true;
        }
        if (!removed) return;
      }
      const runtime = createR1MeetStore(recovery.db), current = await runtime.getBooking(held.booking.id);
      if (current !== null && current.status === 'bot_scheduled' && current.recallBotId === held.botId
        && current.version === held.booking.version && current.keyAttempt === held.booking.keyAttempt) {
        await runtime.setBot({ bookingId: held.booking.id, action: 'replace', expectedVersion: held.booking.version,
          expectedKeyAttempt: held.booking.keyAttempt, nowIso: new Date(deps.now()).toISOString() });
      }
    }
    step = 'manage_recovery_enqueue';
    await deps.enqueue(r1MeetJobs.ensureBot(held.booking.id));
  } catch {
    alert(deps, step);
    throw new Error('r1_public_recovery_unavailable');
  } finally { recovery?.dispose(); }
}

export function moveR1PublicBooking(deps: R1PublicManageDeps, request: R1PublicManageRequest): Promise<R1PublicHttpAnswer> {
  return command(deps, request, r1PublicMoveSchema, async (c, body) => {
    const gridToken = verifyR1MeetGridToken(body.grid_token, deps.now(), deps.source);
    if (gridToken !== 'ok') return c.refuse(gridToken);
    const row = await readManaged(deps, c);
    if (row.status === 'not_found') return c.refuse('not_found');
    if (row.status !== 'ok') { alert(deps, 'manage_rpc_invalid'); return r1PublicError('temporarily_unavailable'); }
    // The slot the booking already holds: the replay of a move that committed (a retry after a lost
    // reply or a 503), answered before can_move because that move may have used the last one. The
    // picker never offers the booking's own time, so only a retry posts it (S06 fix round, S06-WEB-2).
    if (Date.parse(body.slot_start) === Date.parse(row.start_at)) return r1PublicMoved({ start_at: row.start_at, end_at: row.end_at });
    if (!row.can_move) return r1PublicError('move_not_allowed');
    const { input } = await loadR1PublicSlotSnapshot({ store: c.store, config: deps.config, now: deps.now, check: c.check });
    const grid = buildR1PublicSlotGrid(withoutOwnSlot(input, row));
    const slot = findR1PublicSlot(grid, body.slot_start);
    if (!slot?.available) return r1PublicError('slot_unavailable');
    let version = row.version, held: HeldBot | undefined, moved = false;
    const recall = deps.recall;
    try {
      if (row.has_bot) {
        c.check();
        const runtime = createR1MeetStore(c.db), booking = await runtime.getBooking(row.booking_id);
        if (!sameBooking(booking, row) || booking.recallBotId === null) return r1PublicError('move_not_allowed');
        // Replace and the reschedule each take one generation: never remove a bot that cannot be replaced.
        if (booking.version > R1_MEET_MAX_VERSION - 2) return r1PublicError('move_not_allowed');
        if (!recall) return r1PublicError('temporarily_unavailable');
        const state: HeldBot = { booking, botId: booking.recallBotId, release: 'kept', replace: 'none' };
        held = state;
        c.check();
        const released = await releaseRecallBot({
          async getBot(id) { c.check(); const bot = await recall.getBot(id); c.check(); return bot; },
          async deleteScheduledBot(id) {
            c.check();
            // From here a thrown reply may hide a removal: recovery confirms it with one GET.
            state.release = 'unknown';
            await recall.deleteScheduledBot(id);
          },
          async leaveCall() { throw new Error('r1_public_release_dispatched'); },
        }, state.botId, 'undispatched_only');
        // GET said dispatched, or the DELETE answered 405: the bot is on its way, nothing was removed.
        if (released === 'dispatched') { state.release = 'kept'; return r1PublicError('move_not_allowed'); }
        if (released !== 'gone' && released !== 'ended' && released !== 'deleted') throw new Error('r1_public_release_unexpected');
        state.release = 'removed';
        // From here the booking must not keep naming the removed bot: an unsent or unanswered replace is recovered.
        state.replace = 'unknown';
        c.check();
        const replaced = await runtime.setBot({ bookingId: booking.id, action: 'replace', expectedVersion: booking.version,
          expectedKeyAttempt: booking.keyAttempt, nowIso: c.nowIso() });
        state.replace = 'answered';
        if (replaced.status !== 'ok') {
          // Contention is ONE refusal (no second CAS or move); ensure_bot converges from the current row.
          if (['not_found', 'not_allowed', 'version_conflict'].includes(replaced.status)) return r1PublicError('move_not_allowed');
          alert(deps, 'manage_replace_invalid'); return r1PublicError('temporarily_unavailable');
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
      // SQL alone queued ensure_bot and calendar_sync for the winning slot; the Meet URL is unchanged.
      moved = true;
      return r1PublicMoved(result);
    } finally {
      if (recall && held && !moved && held.release !== 'kept') await recoverHeldBot(deps, recall, held);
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
    // The one checkbox (agreement.ts): an id that is not this notice's agreement is stale wording.
    const agreement = checkR1PublicAgreement(template, body.consent.agreement_id);
    if (agreement.status === 'stale') return r1PublicError('consent_stale', template.version);
    c.check();
    const result = await c.store.reconsent({ digest: c.digest, nowIso: c.nowIso(), consent: {
      template_version: template.version, consents: body.consent.consents, in_india: true,
      ip_prefix: minimizeIp(request.ip ?? '') ?? null, user_agent: request.userAgent?.slice(0, 256) || null,
      ...(agreement.status === 'ok' ? { agreement: agreement.agreement } : {}),
    } });
    return result.status === 'ok' ? r1PublicConsented() : c.map('reconsent', result);
  });
}
