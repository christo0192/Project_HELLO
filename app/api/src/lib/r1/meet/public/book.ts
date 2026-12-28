/** Public booking command (unmounted): the order here is part of the privacy contract. */
import type { AshbyClient } from '../../../../integrations/ashby/client.js';
import { minimizeIp } from '../../../audit.js';
import type { supabase } from '../../../supabase.js';
import type { R1MeetPublicConfig } from '../config.js';
import { R1_MEET_DEFAULT_PROFILE_ID } from '../profiles.js';
import type { R1MeetLog } from '../recall-actions.js';
import { checkR1PublicAgreement } from './agreement.js';
import { loadR1PublicUsableTemplate } from './consent-template.js';
import { prepareR1PublicGoogleBooking, compensateR1PublicGoogleBooking,
  type R1PublicGoogleBookingDeps, type R1PublicPreparedGoogleBooking } from './google-booking.js';
import { r1PublicBooked, r1PublicChoose, r1PublicError, r1PublicRefusalCode, r1PublicRefuse, r1PublicUncertain,
  type R1PublicHttpAnswer, type R1PublicTiming } from './http.js';
import { bindR1PublicDbDeadline } from './match-facts-store.js';
import { matchR1PublicBooking } from './match-flow.js';
import { normalizePublicEmail, normalizePublicPhone } from './normalize.js';
import { checkR1PublicPersonR1 } from './person-store.js';
import { readR1PublicBody, r1PublicBookSchema } from './schemas.js';
import { loadR1PublicSlotSnapshot } from './slots-service.js';
import { findR1PublicSlot, R1_PUBLIC_EXPIRY_GRACE_SEC } from './slots.js';
import { createR1MeetPublicStore } from './store.js';
import { r1MeetLookupThrottleKeys, r1MeetNearLimitEntry, r1MeetPublicKeysConfigured, r1MeetThrottleDigest, verifyR1MeetGridToken,
  type R1MeetThrottleEntry } from './tokens.js';

export const R1_PUBLIC_BOOK_BUDGET_MS = 20000;
export const R1_PUBLIC_BOOK_RECONCILE_MS = 5000;
const THROTTLE_WINDOW_SEC = 3600;
/** Per log (one per server): the last window in which each shared-limit line was written. */
const sharedLimitLines = new WeakMap<R1MeetLog, Map<string, number>>();
/** One line per window and server when a shared limit is nearly used up (warn) or full (error). */
function noteSharedLimit(log: R1MeetLog, state: 'near' | 'full', kind: 'lookup' | 'book', nowMs: number): void {
  const window = Math.floor(nowMs / (THROTTLE_WINDOW_SEC * 1000));
  const seen = sharedLimitLines.get(log) ?? new Map<string, number>();
  if (seen.get(`${state}:${kind}`) === window) return;
  sharedLimitLines.set(log, seen.set(`${state}:${kind}`, window));
  try {
    if (state === 'full') log.error({ error_category: 'r1_meet_public_throttle_global', error_type: kind });
    else log.warn({ error_category: 'r1_meet_public_throttle_near', error_type: kind });
  } catch { /* closed metadata only */ }
}
export interface R1PublicBookDeps extends Omit<R1PublicTiming, 'startedAt'> {
  readonly db: typeof supabase;
  readonly ashby: Pick<AshbyClient, 'applicationInfo' | 'candidateInfo' | 'candidateSearch'>;
  readonly config: Extract<R1MeetPublicConfig, { status: 'on' }>;
  readonly active: () => boolean; readonly now: () => number; readonly log: R1MeetLog;
  readonly source?: NodeJS.ProcessEnv;
  readonly randomUuid?: () => string;
  readonly google?: R1PublicGoogleBookingDeps['google'];
}
export interface R1PublicBookRequest {
  readonly body: unknown; readonly startedAt: number;
  /** Resolved by getClientIp(req), never a raw forwarded header. */
  readonly ip: string; readonly userAgent: string | null;
}

export async function bookR1PublicInterview(deps: R1PublicBookDeps, request: R1PublicBookRequest): Promise<R1PublicHttpAnswer> {
  // No port call, parsing or DB builder before the active gate.
  if (!deps.active()) return r1PublicError('booking_disabled');
  const body = readR1PublicBody(r1PublicBookSchema, request.body);
  if (!body) return r1PublicError('invalid_request');
  const timing: R1PublicTiming = { startedAt: request.startedAt, monotonicNow: deps.monotonicNow, sleep: deps.sleep };
  const refuse = (error: Parameters<typeof r1PublicRefuse>[0], version?: string) => r1PublicRefuse(error, timing, version);
  if (!r1MeetPublicKeysConfigured(deps.source)) return r1PublicError('temporarily_unavailable');
  const token = verifyR1MeetGridToken(body.grid_token, deps.now(), deps.source);
  if (token !== 'ok') return refuse(token);
  if (body.website !== '') return refuse('not_found');
  // Typed name is deliberately discarded here. Only normalized identity reaches the lookup ports.
  const email = normalizePublicEmail(body.email), phone = normalizePublicPhone(body.phone);
  let bound: ReturnType<typeof bindR1PublicDbDeadline> | undefined;
  let prepared: R1PublicPreparedGoogleBooking | undefined;
  let commitAttempted = false;
  const googleDeps: R1PublicGoogleBookingDeps = { config: deps.config, log: deps.log,
    monotonicNow: deps.monotonicNow, deadlineAt: request.startedAt + R1_PUBLIC_BOOK_BUDGET_MS,
    active: deps.active, sleep: deps.sleep, randomUuid: deps.randomUuid, google: deps.google };
  const alert = (word: 'setup_error', type: string) => {
    try { deps.log.error({ error_category: `r1_meet_public_${word}`, error_type: type }); } catch { /* closed metadata only */ }
  };
  /** One line per refusal after the match: a closed code (an SQL refusal code), never an id. */
  const refused = (type: string) => {
    if (!/^[a-z0-9_]{1,64}$/.test(type)) return;
    try { deps.log.warn({ error_category: 'r1_meet_public_refused', error_type: type }); } catch { /* closed metadata only */ }
  };
  try {
    bound = bindR1PublicDbDeadline(deps.db, { monotonicNow: deps.monotonicNow, deadlineAt: googleDeps.deadlineAt, active: deps.active });
    const { db, check } = bound;
    const store = createR1MeetPublicStore(db);
    const nowIso = () => new Date(deps.now()).toISOString();
    const throttle = async (entries: readonly R1MeetThrottleEntry[], shared?: 'lookup' | 'book') => {
      check();
      const at = deps.now();
      const limitAt = entries.findIndex((e) => e.bucket === 'global');
      const near = shared && limitAt >= 0 ? r1MeetNearLimitEntry(shared, entries[limitAt]!.limit, deps.source) : null;
      const sent = near ? [...entries, near] : entries;
      const answer = await store.throttleHit({ keys: sent.map((e) => e.key), limits: sent.map((e) => e.limit),
        windowSec: THROTTLE_WINDOW_SEC, nowIso: new Date(at).toISOString() });
      check();
      if (answer.status !== 'ok') throw new Error('r1_public_throttle_invalid');
      // The last count (`near`) only warns: the limits that refuse are the ones the caller named.
      const over = answer.over.filter((index) => index < entries.length);
      if (shared && over.includes(limitAt)) noteSharedLimit(deps.log, 'full', shared, at);
      else if (near && answer.over.includes(entries.length)) noteSharedLimit(deps.log, 'near', shared!, at);
      return over.length === 0;
    };
    const keys = r1MeetLookupThrottleKeys({ ip: request.ip, email, phone }, deps.source);
    if (keys === null) return r1PublicError('temporarily_unavailable');
    // The client IP is spent ALONE first: an IP over its limit stops here, so it can neither use up
    // the shared global:lookup bucket nor write fresh email/phone rows (S06 fix round, S06-SEC-1).
    const ipKeys = keys.filter((e) => e.bucket === 'ip'), identityKeys = keys.filter((e) => e.bucket !== 'ip');
    if (ipKeys.length > 0 && !await throttle(ipKeys)) return r1PublicError('temporarily_unavailable');
    if (!await throttle(identityKeys, 'lookup')) return r1PublicError('temporarily_unavailable');
    check();
    const replay = await store.replay(body.request_id);
    if (replay) return r1PublicBooked(replay);
    /**
     * A same-request_id resubmit can race its own first attempt: before refusing for a taken slot or
     * an existing booking, read the replay again, so a first attempt that committed meanwhile answers
     * its 201 instead of 409 (S06 fix round, S06-COR-1).
     */
    const replayed = async (): Promise<R1PublicHttpAnswer | null> => {
      check();
      const late = await store.replay(body.request_id);
      return late ? r1PublicBooked(late) : null;
    };
    check();
    const { grid } = await loadR1PublicSlotSnapshot({ store, config: deps.config, now: deps.now, check });
    const slot = findR1PublicSlot(grid, body.slot_start);
    if (!slot?.available) return await replayed() ?? r1PublicError('slot_unavailable');
    check();
    const template = await loadR1PublicUsableTemplate(db);
    if (!template) return r1PublicError('temporarily_unavailable');
    if (body.consent.template_version !== template.version) return r1PublicError('consent_stale', template.version);
    if (!body.consent.in_india || !template.required_consents.every((key) => body.consent.consents.includes(key))) return r1PublicError('invalid_request');
    // The one checkbox (agreement.ts): an id that is not this notice's agreement is stale wording.
    const agreement = checkR1PublicAgreement(template, body.consent.agreement_id);
    if (agreement.status === 'stale') return r1PublicError('consent_stale', template.version);
    const selected = await matchR1PublicBooking({ db, ashby: deps.ashby, now: deps.now, monotonicNow: deps.monotonicNow,
      deadlineAt: googleDeps.deadlineAt, check, active: deps.active, requireR1Stage: deps.config.requireR1Stage, log: deps.log,
      source: deps.source }, { email, phone, option: body.option ?? null });
    // Several eligible applications: the candidate chooses, then resubmits the same form with one.
    if (selected.status === 'choose') return await r1PublicChoose(selected.options, timing);
    // The person-wide gate (0154) found a live booking of the person: as the person check below.
    if (selected.status === 'already_booked') return await replayed() ?? await refuse('already_booked');
    if (selected.status !== 'selected') return refuse(selected.status === 'not_found' ? 'not_found' : 'temporarily_unavailable');
    const ids = { candidateId: selected.candidateId, applicationId: selected.applicationId };
    check();
    // The whole person (0151 §3): holds, a live booking elsewhere, a done R1 elsewhere.
    const person = await checkR1PublicPersonR1(db, { ...ids, ashbyCandidateIds: selected.ashbyCandidateIds, nowIso: nowIso() });
    if (person.status === 'refused') {
      refused(`person_${person.code}`);
      if (person.code === 'already_booked') return await replayed() ?? await refuse('already_booked');
      return refuse('not_found');
    }
    if (person.status !== 'eligible') { alert('setup_error', 'person_invalid'); return r1PublicError('temporarily_unavailable'); }
    // No intervening DB/vendor operation: these exact IDs also feed create.
    check();
    const precheck = await store.precheck({ ...ids, nowIso: nowIso() });
    const map = async (answer: { status: 'refused'; code: string } | { status: 'invalid_request'; field: string }) => {
      if (answer.status === 'invalid_request') { alert('setup_error', 'rpc_invalid'); return r1PublicError('temporarily_unavailable'); }
      refused(`book_${answer.code}`);
      if (['role_not_configured', 'consent_template_unavailable', 'created_by_unknown'].includes(answer.code)) alert('setup_error', answer.code);
      const error = r1PublicRefusalCode('book', answer.code);
      if (error === 'already_booked' || error === 'slot_unavailable') {
        const late = await replayed();
        if (late) return late;
      }
      if (error === 'consent_stale') {
        check();
        const newest = await loadR1PublicUsableTemplate(db);
        return newest ? r1PublicError('consent_stale', newest.version) : r1PublicError('temporarily_unavailable');
      }
      return refuse(error);
    };
    if (precheck.status !== 'eligible') return await map(precheck);
    const bookDigest = r1MeetThrottleDigest('global', 'book', deps.source);
    if (!bookDigest || !await throttle([{ key: bookDigest, bucket: 'global', limit: 40 }], 'book')) return r1PublicError('temporarily_unavailable');
    check();
    if (!deps.active()) return r1PublicError('booking_disabled');
    const preparation = await prepareR1PublicGoogleBooking(googleDeps, { startAt: slot.startAt, endAt: slot.endAt });
    if (preparation.status !== 'prepared') return r1PublicError('temporarily_unavailable');
    prepared = preparation;
    check();
    if (!deps.active()) throw new Error('r1_public_inactive');
    commitAttempted = true;
    const result = await store.create({ ...ids, bookingId: prepared.bookingId, requestId: body.request_id,
      startAt: slot.startAt, endAt: slot.endAt, meetUrl: prepared.meetUrl, createdBy: deps.config.serviceUserId,
      slotSeats: grid.seats, publicDayLimit: grid.publicDayLimit, botDayLimit: grid.botDayLimit,
      objectiveProfile: R1_MEET_DEFAULT_PROFILE_ID, expiryGraceSec: R1_PUBLIC_EXPIRY_GRACE_SEC,
      consent: { template_version: template.version, consents: [...body.consent.consents], in_india: true,
        ip_prefix: minimizeIp(request.ip) ?? null, user_agent: request.userAgent?.slice(0, 256) ?? null,
        ...(agreement.status === 'ok' ? { agreement: agreement.agreement } : {}) }, nowIso: nowIso() });
    if (result.status === 'booked') {
      // A valid but inconsistent success is also uncertain; never delete its possible event.
      if (result.booking_id !== prepared.bookingId || result.candidate_id !== ids.candidateId
        || result.start_at !== slot.startAt || result.end_at !== slot.endAt) throw new Error('r1_public_commit_mismatch');
      return r1PublicBooked(result);
    }
    if (result.status === 'replayed') {
      if (result.booking_id !== prepared.bookingId) await compensateR1PublicGoogleBooking(googleDeps, prepared.eventId);
      return r1PublicBooked(result);
    }
    // A closed refusal/invalid_request is proof this attempt did not commit.
    await compensateR1PublicGoogleBooking(googleDeps, prepared.eventId);
    prepared = undefined;
    return await map(result);
  } catch {
    if (prepared && !commitAttempted) await compensateR1PublicGoogleBooking(googleDeps, prepared.eventId);
    if (prepared && commitAttempted) {
      // Separate, bounded reconciliation allowance. It ignores a new flag-off: existing work owns
      // its event. An empty read (even two) cannot disprove an unknown/in-flight transaction.
      let recovery: ReturnType<typeof bindR1PublicDbDeadline> | undefined;
      try {
        recovery = bindR1PublicDbDeadline(deps.db, { monotonicNow: deps.monotonicNow,
          deadlineAt: deps.monotonicNow() + R1_PUBLIC_BOOK_RECONCILE_MS });
        const store = createR1MeetPublicStore(recovery.db);
        const winner = await store.replay(body.request_id);
        const own = await store.reconcileBooking(prepared.bookingId);
        if (winner) {
          // Only a persisted different winner AND absent own booking prove this event lost.
          if (winner.booking_id !== prepared.bookingId && own === null) await compensateR1PublicGoogleBooking(googleDeps, prepared.eventId);
          else if (winner.booking_id !== prepared.bookingId) { alert('setup_error', 'commit_inconsistent'); return r1PublicError('temporarily_unavailable'); }
          return r1PublicBooked(winner);
        }
      } catch { /* preserve possible winner; never serialize a transport error */ }
      finally { recovery?.dispose(); }
      alert('setup_error', 'commit_uncertain');
      // The commit may have landed: 504, which the page reads as uncertain and retries with the SAME
      // request_id, so a landed booking replays (S06 fix round, S06-WEB-1).
      return r1PublicUncertain();
    }
    return r1PublicError('temporarily_unavailable');
  } finally { bound?.dispose(); }
}
