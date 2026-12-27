/**
 * routes/phone.ts — the internal phone screening calendar, engagement,
 * health and control API.
 *
 * Mounted AFTER the global recruiter-auth and viewer-read-only middleware, so
 * an unauthenticated caller is already rejected with 401 and a viewer is
 * already rejected on every non-GET. Reads then require interviewer+; every
 * mutation additionally requires admin.
 *
 *   GET    /calendar?from=&to=        interviewer+  internal appointments in a range
 *   GET    /calendar/slots?date=      interviewer+  one IST day's slot grid
 *   GET    /engagements/:id           interviewer+  one engagement, sanitized
 *   GET    /health                    interviewer+  backlog, halt, window, concurrency
 *   GET    /halt-state                interviewer+  the halt switch only (0186), unaudited
 *   POST   /appointments              admin         book a slot
 *   PATCH  /appointments/:id          interviewer   reschedule (atomic supersede)
 *   DELETE /appointments/:id          interviewer   cancel
 *   POST   /halt                      admin         raise the kill switch
 *   POST   /halt/clear                admin         lower it
 *   GET    /suppressions/:candidateId interviewer+  is this line do-not-call
 *   POST   /suppressions/:candidateId admin         never call this line
 *   DELETE /suppressions/:candidateId admin         lift that
 *
 * ── THIS IS AN OPERATOR SURFACE, NOT A CANDIDATE ONE ──────────────────
 * Nothing here is reachable by a candidate, and nothing here contacts a
 * candidate. There is no Google Calendar call, no email, no stage move and no
 * scorecard write — and no dialing: not one route can cause a call to be
 * placed. Booking a slot records an intention; `admit_phone_attempt` remains
 * the only thing that dials, and it is not mounted.
 *
 * ── WHAT MAY CROSS THIS BOUNDARY ──────────────────────────────────────
 * Opaque ids, closed-vocabulary states, bounded integers, instants, and the
 * candidate's display name, reference and pipeline status. NOT: a phone number
 * in any form, a suppression digest, a SIP call id, a room name, a participant
 * identity, an egress id, a lease token or owner, a provider event id, provider
 * metadata, or a transcript. Most of those cannot leak because the read store
 * never selects them — omission, not redaction, is the control. See
 * `lib/phone-screening/read-stores.ts`.
 *
 * ── THE DATABASE DECIDES, THE ROUTE AUTHORIZES ────────────────────────
 * Every mutation delegates to a 0042 SECURITY DEFINER RPC and writes nothing
 * directly. Slot legality, the 09:00-21:00 IST window, the IST-midnight
 * straddle, optimistic versions and the atomic supersede all live inside those
 * RPCs under a row lock. This route contributes authentication, the role gate,
 * shape validation, the audit record and the status-to-HTTP mapping — and
 * nothing else that could disagree with the schema.
 *
 * ── DISABLED BY DEFAULT ───────────────────────────────────────────────
 * `PHONE_SCREENING_ENABLED` defaults to false. While it is off, every READ
 * answers 200 with `enabled: false` and an empty projection, having performed
 * ZERO database work, and every WRITE is refused with 503. Reporting "the
 * feature is off" is safe; performing a mutation for a feature nobody has
 * turned on is not.
 */

import { Router, type Request, type Response } from 'express';
import { supabase } from '../lib/supabase.js';
import { requireRole } from '../lib/rbac.js';
import { recordAudit } from '../lib/audit.js';
import { validateBody, validateParams, validateQuery } from '../lib/validation.js';
import { idParamSchema } from '../schemas/common.js';
import {
  phoneAppointmentCancelSchema,
  phoneAppointmentCreateSchema,
  phoneAppointmentPatchSchema,
  phoneCalendarQuerySchema,
  phoneCandidateIdParamSchema,
  phoneHaltClearSchema,
  phoneHaltSchema,
  phoneSlotsQuerySchema,
  phoneSuppressionCreateSchema,
  type PhoneSuppressionCreateInput,
} from '../schemas/phone-api.js';
import {
  IST_TIME_ZONE,
  PHONE_BUDGET_CEILINGS,
  PHONE_IST_WINDOW_CLOSE_AT,
  PHONE_IST_WINDOW_OPEN_AT,
  PHONE_TEMPORARY_247_UNTIL_IST,
  PHONE_SUBSTRATE_RESIDUALS,
  buildPhoneSlotGrid,
  createPhoneReadStore,
  createPhoneStores,
  describePhoneScreeningConfig,
  istDayInstantRange,
  istWallClock,
  loadPhoneScreeningConfig,
  parseIstCalendarDate,
  type PhoneAppointmentRow,
  type PhoneCandidateRow,
  type PhoneEngagementRow,
  type PhoneHaltReason,
  type PhoneReadStore,
  type PhoneStores,
} from '../lib/phone-screening/index.js';
import {
  phoneRuntimeView,
  phoneRuntimeDegradeReasons,
} from '../lib/phone-runtime/health.js';
import { wake } from '../lib/wake-bus.js'; // M045 S3
import { inboundServerRuntime } from '../integrations/livekit-phone-inbound/server/runtime.js'; // M065
import { describePhoneInboundConfig, loadPhoneInboundConfig } from '../integrations/plivo-callback/config.js'; // M065
import {
  createPhoneDueRpcReader,
  type PhoneDueGateAnswer,
  type PhoneDueRpcReader,
} from '../lib/phone-runtime/due-read.js';

// ═══════════════════════════════════════════════════════════════════════
// Bounds
// ═══════════════════════════════════════════════════════════════════════

/** Rows one calendar request may return. Asking for one more detects truncation. */
const CALENDAR_ROW_LIMIT = 200;

/**
 * Live appointments one IST day's capacity projection will consider.
 *
 * A cap that silently truncated would make `booked` and `remaining` quietly
 * WRONG in the unsafe direction — fewer bookings seen means more capacity
 * claimed. So the read asks for one more than this and the response says
 * plainly when the day held more, which turns the projection into a stated
 * lower bound instead of a confident under-count.
 */
const SLOT_OCCUPANCY_LIMIT = 400;

/** Attempts shown on one engagement. 0042 bounds an engagement's budgets to
 *  three no-answers, three reconnects and five provider failures, so a healthy
 *  engagement has far fewer; the cap is a guard, not a page size. */
const ATTEMPT_LIMIT = 50;

// ═══════════════════════════════════════════════════════════════════════
// Small helpers
// ═══════════════════════════════════════════════════════════════════════

/** `HH:MM` in IST for a UTC ISO instant, or null if it is unparseable. */
function istClock(iso: string | null): string | null {
  if (iso === null) return null;
  const ms = Date.parse(iso);
  if (Number.isNaN(ms)) return null;
  const w = istWallClock(new Date(ms));
  return `${String(w.hour).padStart(2, '0')}:${String(w.minute).padStart(2, '0')}`;
}

/**
 * `YYYY-MM-DD HH:MM` in IST — the wall clock WITH its date.
 *
 * Used for `next_eligible_at`, which is the one derived display field where a
 * bare time is ambiguous by exactly one day: the provider-error rule defers to
 * the next legal instant on the NEXT IST day, so "09:00" alone reads as this
 * morning. An appointment's `ist_start` can stay a bare time because its
 * `ist_date` sits beside it.
 */
function istStamp(iso: string | null): string | null {
  if (iso === null) return null;
  const ms = Date.parse(iso);
  if (Number.isNaN(ms)) return null;
  const w = istWallClock(new Date(ms));
  const date = `${String(w.year).padStart(4, '0')}-${String(w.month).padStart(2, '0')}-${String(w.day).padStart(2, '0')}`;
  return `${date} ${String(w.hour).padStart(2, '0')}:${String(w.minute).padStart(2, '0')}`;
}

/** The window block every read echoes, so no client re-derives the time zone. */
function windowBlock(): Record<string, unknown> {
  return {
    time_zone: IST_TIME_ZONE,
    open_ist: PHONE_IST_WINDOW_OPEN_AT,
    close_ist: PHONE_IST_WINDOW_CLOSE_AT,
    temporary_247_until_ist: PHONE_TEMPORARY_247_UNTIL_IST,
  };
}

/** The four P1 residuals, serialized. See `lib/phone-screening/residuals.ts`. */
function residualBlock(): Array<Record<string, unknown>> {
  return PHONE_SUBSTRATE_RESIDUALS.map((r) => ({
    code: r.code,
    writer: r.writer,
    appointment_status: r.appointmentStatus,
    owner: r.owner,
  }));
}

function candidateBlock(row: PhoneCandidateRow | undefined): Record<string, unknown> | null {
  if (!row) return null;
  return { id: row.id, name: row.name, status: row.status, reference: row.reference };
}

function appointmentBlock(row: PhoneAppointmentRow): Record<string, unknown> {
  return {
    id: row.id,
    engagement_id: row.engagementId,
    starts_at: row.startsAt,
    ends_at: row.endsAt,
    ist_date: row.istDate,
    ist_start: istClock(row.startsAt),
    ist_end: istClock(row.endsAt),
    status: row.status,
    source: row.source,
    // Always null today: nothing in 0042 writes it. Reported rather than
    // dropped so the residual stays visible instead of looking like an
    // absent feature. See `residualBlock()`.
    confirmed_at: row.confirmedAt,
    cancel_reason: row.cancelReason,
    version: row.version,
    created_at: row.createdAt,
    updated_at: row.updatedAt,
  };
}

/**
 * The three budgets, each as used/ceiling/exhausted.
 *
 * The ceilings are `PHONE_BUDGET_CEILINGS`, which mirror the 0042 CHECK
 * constraints and are drift-tested against the migration text. They are not
 * re-decided here, and `exhausted` uses `>=` so a row that somehow exceeded a
 * ceiling still reads as exhausted rather than as having room left.
 */
function budgetBlock(row: PhoneEngagementRow): Record<string, unknown> {
  const one = (used: number, ceiling: number): Record<string, unknown> => ({
    used,
    ceiling,
    exhausted: used >= ceiling,
  });
  return {
    no_answer: one(row.noAnswerAttempts, PHONE_BUDGET_CEILINGS.noAnswer),
    reconnect: one(row.reconnectsUsed, PHONE_BUDGET_CEILINGS.reconnect),
    provider_failure: one(row.providerFailures, PHONE_BUDGET_CEILINGS.providerFailure),
  };
}

// ── Status → HTTP, written down once per RPC ──────────────────────────

/**
 * Every RPC refusal maps to 409 with the refusal's own status as the error
 * code — the Ashby Mission Control precedent, and the reason each HTTP status
 * on this surface carries exactly ONE response shape.
 *
 * `slot_in_past` and `window_closed` are conflicts rather than bad requests:
 * the payload was well formed and correctly typed, and what refused it was the
 * state of the world at the instant the RPC ran. Reporting them as 400 would
 * also make 400 ambiguous between a Zod shape failure and a substrate refusal,
 * which is a distinction a client must be able to make without guessing.
 *
 * Only three answers escape that rule: `ok`-shaped successes, `not_found`
 * (404), and `unknown_status` — which is not a refusal at all but "we never got
 * an answer", and is therefore a 500.
 */
function refusalStatusCode(status: string): number {
  if (status === 'not_found') return 404;
  // 0094: the suppression RPCs address a CANDIDATE, so their "no such row" is
  // spelled differently. Without this it would map to 409, telling a caller
  // their request conflicted with some state when in fact the candidate does
  // not exist — the one refusal a client can actually fix by looking again.
  if (status === 'candidate_not_found') return 404;
  if (status === 'unknown_status') return 500;
  return 409;
}

/** The one place a refusal becomes a response. */
function sendRefusal(res: Response, status: string): void {
  const code = refusalStatusCode(status);
  res.status(code).json({
    ok: false,
    error: code === 500 ? 'phone_rpc_unknown_status' : status,
  });
}

export interface PhoneApiDeps {
  /** Injected read projection store. Production builds one lazily. */
  readStore?: PhoneReadStore;
  /** Injected 0042 RPC store. Production builds one lazily. */
  stores?: PhoneStores;
  /** Injected env map for deterministic feature-flag tests. */
  configSource?: NodeJS.ProcessEnv;
  /** Injected clock. Every RPC is handed `p_now` explicitly. */
  now?: () => Date;
  /** M045 S5a. Injected `phone_due_gate` read for `/halt-state`. Production builds one lazily. */
  dueGate?: (input: { now: Date }) => Promise<PhoneDueGateAnswer>;
  /** M045 S5a. Injected `phone_due_stuck_sessions` read for `/health`. Production builds one lazily. */
  stuckSessions?: () => Promise<number>;
  /** M065. Injected health of the inbound call server. Production asks the process's own runtime. */
  inboundServerHealth?: () => Promise<Record<string, unknown> | null>;
  /** M065. The settings of the inbound bridge, as booleans and counts. Production reads the process's own settings. */
  inboundBridgeHealth?: () => Record<string, unknown> | null;
}

export function createPhoneApiRouter(deps: PhoneApiDeps = {}): Router {
  const router = Router();

  let cachedRead: PhoneReadStore | undefined = deps.readStore;
  const readStore = (): PhoneReadStore => {
    if (!cachedRead) cachedRead = createPhoneReadStore(supabase as never);
    return cachedRead;
  };

  let cachedWrite: PhoneStores | undefined = deps.stores;
  const writeStore = (): PhoneStores => {
    if (!cachedWrite) cachedWrite = createPhoneStores(supabase as never);
    return cachedWrite;
  };

  // M045 S5a. The 0186 reads. Injected ones are used as given. A router built
  // with injected stores but none of these has not been given that seam, and
  // must not reach for the global client behind its caller's back (in a test
  // that would be a live network call), so each answers "not read" instead,
  // exactly as the duplicate-holds read on /health does. Production injects
  // nothing and builds one reader lazily from the same client.
  let cachedDueReader: PhoneDueRpcReader | undefined;
  const dueReader = (): PhoneDueRpcReader => {
    if (!cachedDueReader) cachedDueReader = createPhoneDueRpcReader(supabase as never);
    return cachedDueReader;
  };
  const dueGate: ((input: { now: Date }) => Promise<PhoneDueGateAnswer>) | undefined =
    deps.dueGate ?? (deps.stores ? undefined : (input) => dueReader().dueGate(input));
  const stuckSessions: (() => Promise<number>) | undefined =
    deps.stuckSessions ?? (deps.stores ? undefined : () => dueReader().stuckSessions());

  const inboundServerHealth = deps.inboundServerHealth
    ?? (deps.stores ? async () => null : () => inboundServerRuntime().health());
  const inboundBridgeHealth = (): Record<string, unknown> | null => {
    try {
      return deps.inboundBridgeHealth
        ? deps.inboundBridgeHealth()
        : describePhoneInboundConfig(loadPhoneInboundConfig(deps.configSource ?? process.env));
    } catch { return null; }
  };
  const config = () => loadPhoneScreeningConfig(deps.configSource ?? process.env);
  const now = (): Date => deps.now?.() ?? new Date();

  /**
   * Refuse a mutation while the feature is off. Returns true when the caller
   * must stop. No store is touched, so a disabled deployment cannot write.
   */
  function refuseIfDisabled(res: Response): boolean {
    if (config().screeningEnabled) return false;
    res.status(503).json({ ok: false, error: 'phone_screening_disabled' });
    return true;
  }

  /**
   * A mutation's audit is fail-closed: `resource.create`/`update`/`delete` are
   * in `FAIL_CLOSED_EVENTS`, so `recordAudit` THROWS when the sink fails and
   * the caller must not report success.
   *
   * `compensate` runs before the 500 — but ONLY where undoing is the safe
   * direction, which is a much shorter list than "wherever undoing is
   * possible".
   *
   * `POST /halt` deliberately passes NO compensation. Undoing a raised kill
   * switch means resuming the dialer, so compensating there would fail OPEN on
   * the one control whose entire purpose is to stop billable calls to real
   * candidates — and it would do so on the strength of OUR sink outage, which
   * is plausibly the same outage that caused the operator to halt. It would
   * also be unsound under concurrency: a second admin who halted a moment later
   * is told the dialer is stopped, and our rollback would lift the halt they
   * are relying on. And it is not even buying the thing it claims to: 0042's
   * `set_phone_halt` writes its OWN `audit_events` row inside the same
   * transaction as the halt, so a raised halt is durably audited whether or not
   * this route's sink is reachable.
   *
   * `POST /halt/clear` DOES compensate, for the mirror-image reason: undoing a
   * clear means re-raising the stop, which is the fail-closed direction.
   *
   * An appointment supersede is not reversible at all — the previous row is
   * already `superseded` and re-creating it would be a second,
   * differently-shaped mutation — so it reports `rolled_back: false` and the
   * client re-reads.
   */
  async function auditOrFail(
    req: Request,
    res: Response,
    event: 'resource.create' | 'resource.update' | 'resource.delete',
    statusCode: number,
    metadata: Record<string, unknown>,
    compensate?: () => Promise<boolean>,
  ): Promise<boolean> {
    try {
      await recordAudit(req, event, statusCode, { metadata });
      return true;
    } catch {
      let rolledBack = false;
      if (compensate) {
        try {
          rolledBack = await compensate();
        } catch {
          rolledBack = false;
        }
      }
      res.status(500).json({
        ok: false,
        error: 'phone_audit_write_failed',
        rolled_back: rolledBack,
      });
      return false;
    }
  }

  // ══════════════════════════════════════════════════════════════════
  //  GET /calendar — the internal appointment calendar
  // ══════════════════════════════════════════════════════════════════

  router.get(
    '/calendar',
    requireRole('interviewer'),
    validateQuery(phoneCalendarQuerySchema),
    async (req: Request, res: Response) => {
      const { from, to } = req.query as unknown as { from: string; to: string };
      const base = {
        ok: true as const,
        range: { from, to },
        window: windowBlock(),
      };
      if (!config().screeningEnabled) {
        res.json({ ...base, enabled: false, count: 0, truncated: false, appointments: [] });
        return;
      }
      try {
        // Appointments are one read. Their engagements, then those engagements'
        // candidates, are read in batches of PHONE_READ_ID_BATCH ids, and any
        // failed batch fails the whole read: never a partial calendar. Reads stay
        // bounded by the page size; resolving a candidate per appointment would
        // be the N+1 this shape makes impossible.
        const rows = await readStore().listAppointmentsByStart({
          fromIso: from,
          toIso: to,
          limit: CALENDAR_ROW_LIMIT + 1,
        });
        const truncated = rows.length > CALENDAR_ROW_LIMIT;
        const shown = truncated ? rows.slice(0, CALENDAR_ROW_LIMIT) : rows;

        const engagements = await readStore().listEngagementsByIds(
          shown.map((a) => a.engagementId),
        );
        const engagementById = new Map(engagements.map((e) => [e.id, e]));
        const candidates = await readStore().listCandidatesByIds(
          engagements.map((e) => e.candidateId),
        );
        const candidateById = new Map(candidates.map((c) => [c.id, c]));

        const appointments = shown.map((a) => {
          const engagement = engagementById.get(a.engagementId);
          return {
            ...appointmentBlock(a),
            // Null only if the parent row vanished between the two reads. The
            // FK cascades, so this is a torn read, not a missing relationship —
            // reported as null rather than guessed at.
            engagement_state: engagement?.state ?? null,
            // The agent (role) pipeline this call belongs to — the web
            // calendar's agent filter keys on it. Deliberately the ENGAGEMENT's
            // role, not `candidates.role_id`: the engagement's role is stamped
            // when the cycle opens and stays with the call, while the
            // candidate's role is current state that can move after the call
            // was booked (0047 then flags the old engagement
            // `identity_mismatch` rather than re-homing it). It sits beside
            // `engagement_state` because it is an engagement fact, not a
            // candidate one. Null on the same torn read, or when the
            // engagement carries no role; a bare id — labels come from the
            // operator's own role-scoped `/api/roles` read.
            role_id: engagement?.roleId ?? null,
            candidate: candidateBlock(
              engagement ? candidateById.get(engagement.candidateId) : undefined,
            ),
          };
        });

        await recordAudit(req, 'resource.list', 200, {
          metadata: {
            resource: 'phone_appointment',
            count: appointments.length,
            truncated,
          },
        });
        res.json({ ...base, enabled: true, count: appointments.length, truncated, appointments });
      } catch {
        res.status(500).json({ ok: false, error: 'phone_read_error' });
      }
    },
  );

  // ══════════════════════════════════════════════════════════════════
  //  GET /calendar/slots — one IST day, capacity-projected
  // ══════════════════════════════════════════════════════════════════

  router.get(
    '/calendar/slots',
    requireRole('interviewer'),
    validateQuery(phoneSlotsQuerySchema),
    async (req: Request, res: Response) => {
      const { date } = req.query as unknown as { date: string };
      const cfg = config();
      const base = {
        ok: true as const,
        date,
        window: windowBlock(),
        slot_seconds: cfg.slotSeconds,
      };
      if (!cfg.screeningEnabled) {
        res.json({
          ...base,
          enabled: false,
          max_concurrent: null,
          booked_total: 0,
          occupancy_truncated: false,
          slots: [],
        });
        return;
      }
      try {
        const calendarDate = parseIstCalendarDate(date);
        // The whole IST DAY, not only the window: an appointment that legally
        // begins at 20:45 runs past the 21:00 close and still occupies its slot.
        const range = istDayInstantRange(calendarDate);
        const live = await readStore().listLiveAppointmentsByStart({
          fromIso: range.fromIso,
          toIso: range.toIso,
          limit: SLOT_OCCUPANCY_LIMIT + 1,
        });
        const occupancyTruncated = live.length > SLOT_OCCUPANCY_LIMIT;
        const counted = occupancyTruncated ? live.slice(0, SLOT_OCCUPANCY_LIMIT) : live;
        const slots = buildPhoneSlotGrid({
          date: calendarDate,
          slotSeconds: cfg.slotSeconds,
          now: now(),
          occupancy: counted.map((a) => ({ startsAt: a.startsAt, endsAt: a.endsAt })),
        });
        await recordAudit(req, 'resource.list', 200, {
          metadata: {
            resource: 'phone_slot',
            count: slots.length,
            booked_total: counted.length,
            occupancy_truncated: occupancyTruncated,
          },
        });
        res.json({
          ...base,
          enabled: true,
          // The fleet cap, mirrored from `phone_max_concurrent()`. Identical on
          // every slot, so it is reported once rather than twenty-four times.
          max_concurrent: slots[0]?.maxConcurrent ?? null,
          booked_total: counted.length,
          // True when the IST day held more live appointments than the
          // projection counted. `booked` is then a LOWER bound and `remaining`
          // an UPPER one; saying so is the difference between a bounded read
          // and a wrong answer.
          occupancy_truncated: occupancyTruncated,
          slots: slots.map((s) => ({
            starts_at: s.startsAt,
            ends_at: s.endsAt,
            ist_start: s.istStart,
            ist_end: s.istEnd,
            booked: s.booked,
            remaining: s.remaining,
            bookable: s.bookable,
            refusals: s.refusals,
          })),
        });
      } catch {
        res.status(500).json({ ok: false, error: 'phone_read_error' });
      }
    },
  );

  // ══════════════════════════════════════════════════════════════════
  //  GET /engagements/:id
  // ══════════════════════════════════════════════════════════════════

  router.get(
    '/engagements/:id',
    requireRole('interviewer'),
    validateParams(idParamSchema),
    async (req: Request, res: Response) => {
      const id = req.params.id as string;
      if (!config().screeningEnabled) {
        res.json({
          ok: true,
          enabled: false,
          engagement: null,
          candidate: null,
          appointment: null,
          attempts: [],
          attempts_truncated: false,
        });
        return;
      }
      try {
        const engagement = await readStore().getEngagement(id);
        if (!engagement) {
          res.status(404).json({ ok: false, error: 'not_found' });
          return;
        }
        // Three further bounded reads, none of them per-row.
        const [candidates, appointment, attempts] = await Promise.all([
          readStore().listCandidatesByIds([engagement.candidateId]),
          readStore().getLiveAppointmentForEngagement(engagement.id),
          readStore().listAttemptsForEngagement({
            engagementId: engagement.id,
            limit: ATTEMPT_LIMIT + 1,
          }),
        ]);
        const attemptsTruncated = attempts.length > ATTEMPT_LIMIT;
        const shownAttempts = attemptsTruncated ? attempts.slice(0, ATTEMPT_LIMIT) : attempts;

        await recordAudit(req, 'resource.read', 200, {
          metadata: {
            resource: 'phone_engagement',
            engagement_id: engagement.id,
            attempt_count: shownAttempts.length,
          },
        });
        res.json({
          ok: true,
          enabled: true,
          engagement: {
            id: engagement.id,
            state: engagement.state,
            state_reason: engagement.stateReason,
            epoch: engagement.epoch,
            version: engagement.version,
            terminal: engagement.terminalAt !== null,
            terminal_at: engagement.terminalAt,
            next_eligible_at: engagement.nextEligibleAt,
            next_eligible_ist: istStamp(engagement.nextEligibleAt),
            last_attempt_at: engagement.lastAttemptAt,
            created_at: engagement.createdAt,
            updated_at: engagement.updatedAt,
            budgets: budgetBlock(engagement),
          },
          candidate: candidateBlock(candidates[0]),
          appointment: appointment ? appointmentBlock(appointment) : null,
          attempts: shownAttempts.map((a) => ({
            id: a.id,
            attempt_seq: a.attemptSeq,
            epoch: a.epoch,
            kind: a.kind,
            state: a.state,
            outcome_class: a.outcomeClass,
            ist_date: a.istDate,
            prior_engagement_state: a.priorEngagementState,
            admitted_at: a.admittedAt,
            answered_at: a.answeredAt,
            classified_at: a.classifiedAt,
            ended_at: a.endedAt,
          })),
          attempts_truncated: attemptsTruncated,
        });
      } catch {
        res.status(500).json({ ok: false, error: 'phone_read_error' });
      }
    },
  );

  // ══════════════════════════════════════════════════════════════════
  //  GET /health
  // ══════════════════════════════════════════════════════════════════

  router.get('/health', requireRole('interviewer'), async (req: Request, res: Response) => {
    // Express 4 does not catch a rejected promise from an async handler, so a
    // throw anywhere below would hang the request rather than answer it. Every
    // other handler is already wrapped; this one is too.
    try {
      await handleHealth(req, res);
    } catch {
      res.status(500).json({ ok: false, error: 'phone_read_error' });
    }
  });

  async function handleHealth(req: Request, res: Response): Promise<void> {
    const cfg = config();
    const configBlock = describePhoneScreeningConfig(cfg);
    // PROCESS-LOCAL. This block describes the loops running in THIS api
    // process and nothing else. On a multi-process deployment each replica
    // answers for itself, so a reader must not treat `enabled: false` here as
    // "the fleet is idle" — only as "this process is not running the loops".
    // It is computed before the branch because all three responses carry it:
    // a disabled screening flag and an unreadable backlog are both states in
    // which an operator still needs to know whether the loops are turning.
    const runtimeBlock = phoneRuntimeView(now());
    // M065: the inbound call server. In all three answers, like the block above: it has its own switches. It
    // reports a failed read inside itself (`readable: false`), waits at most 1.5 s and never throws.
    const inboundBlock = { server: await inboundServerHealth(), bridge: inboundBridgeHealth() };
    if (!cfg.screeningEnabled) {
      res.json({
        ok: true,
        enabled: false,
        status: 'disabled',
        reasons: ['phone_screening_disabled'],
        config: configBlock,
        window: { ...windowBlock(), open_now: null, ist_date: null },
        admission: null,
        concurrency: null,
        engagements_by_state: null,
        appointments: null,
        ingress: null,
        backlog_unavailable: false,
        // 0114 (C8): not read while the lane is off.
        identity_holds: null,
        // M045 S5a: not read while the lane is off.
        stuck_terminal_sessions: null,
        residuals: residualBlock(),
        runtime: runtimeBlock,
        inbound: inboundBlock,
      });
      return;
    }

    // A backlog read failure must not take the surface down — and must not be
    // reported as a healthy zero either. Every count block becomes NULL rather
    // than 0, because "we could not read it" and "there is none" are different
    // answers and only one of them means everything is fine.
    let backlog: Awaited<ReturnType<PhoneStores['backlog']>> | null = null;
    try {
      const result = await writeStore().backlog({ now: now() });
      backlog = result.status === 'ok' ? result : null;
    } catch {
      backlog = null;
    }

    // `engagementsByState` is checked alongside the other four: it is optional
    // on `PhoneBacklogResult`, and rendering an absent map as `{}` would say
    // "no engagements in any state" — the exact healthy zero every sibling
    // block refuses to emit.
    if (!backlog || !backlog.admission || !backlog.attempts || !backlog.appointments
        || !backlog.events || !backlog.engagementsByState) {
      res.json({
        ok: true,
        enabled: true,
        status: 'degraded',
        reasons: ['backlog_unavailable'],
        config: configBlock,
        window: { ...windowBlock(), open_now: null, ist_date: null },
        admission: null,
        concurrency: null,
        engagements_by_state: null,
        appointments: null,
        ingress: null,
        backlog_unavailable: true,
        // 0114 (C8): null with every other count block — "could not read".
        identity_holds: null,
        stuck_terminal_sessions: null,
        residuals: residualBlock(),
        runtime: runtimeBlock,
        inbound: inboundBlock,
      });
      return;
    }

    const reasons: string[] = [];
    // A MISSING control singleton reads as halted — 0042 fails closed on an
    // unreadable kill switch and so does this surface.
    if (!backlog.admission.controlPresent) reasons.push('halt_unreadable');
    if (backlog.admission.halted) reasons.push('admission_halted');
    // Live attempts whose lease has lapsed are holding a fleet slot that no
    // worker is heartbeating; they are waiting for the reclaim sweep.
    if (backlog.attempts.live > backlog.attempts.liveWithUnexpiredLease) {
      reasons.push('attempt_leases_expired');
    }
    if (
      backlog.attempts.maxConcurrent > 0 &&
      backlog.attempts.liveWithUnexpiredLease >= backlog.attempts.maxConcurrent
    ) {
      reasons.push('fleet_at_capacity');
    }
    // Overdue slots are the honest signal that no expiry sweep has run: nothing
    // in this phase calls `expire_phone_appointments`, so the status column
    // cannot catch up on its own. See the `appointment_missed_*` residual.
    if (backlog.appointments.overdue > 0) reasons.push('appointments_overdue');
    // Appended LAST so the pre-existing backlog reasons keep their order and
    // meaning. These are additive: a stale or erroring loop degrades the
    // surface even when every backlog count is healthy, because a healthy
    // backlog with no worker turning is precisely the silent-stall case.
    reasons.push(...phoneRuntimeDegradeReasons(runtimeBlock));

    // 0114 (C8). Engagements HELD as a same-job duplicate application, as a
    // bare count. Not a degradation reason: a hold is the guard working, and
    // only a human can decide to release one. Null — never 0 — when the read
    // is unavailable, for the same reason every count block above is.
    //
    // Read through the INJECTED read store when there is one. A router built
    // with injected write stores but no read store has not been given a
    // durable read seam, and must not reach for the global client behind its
    // caller's back (in a test that would be a live network call), so it
    // reports null — "not read" — instead. Production injects neither and
    // builds both lazily from the same client.
    let identityHolds: number | null = null;
    const readForHolds = deps.readStore ?? (deps.stores ? undefined : readStore());
    if (readForHolds?.countDuplicateApplicationHolds) {
      try {
        identityHolds = await readForHolds.countDuplicateApplicationHolds();
      } catch {
        identityHolds = null;
      }
    }

    // M045 S5a. Due engagements bound to a session that can never resume: the
    // dialable read drops them (the session port would refuse them every pass),
    // so they are counted here instead. A bare count, not a degradation reason;
    // null (never 0) when it could not be read or this router was not given
    // the read.
    let stuckTerminalSessions: number | null = null;
    if (stuckSessions !== undefined) {
      try {
        stuckTerminalSessions = await stuckSessions();
      } catch {
        stuckTerminalSessions = null;
      }
    }

    await recordAudit(req, 'resource.read', 200, {
      metadata: { resource: 'phone_health', reason_count: reasons.length },
    });

    res.json({
      ok: true,
      enabled: true,
      status: reasons.length === 0 ? 'ok' : 'degraded',
      reasons,
      config: configBlock,
      window: {
        ...windowBlock(),
        open_now: backlog.windowOpen ?? null,
        ist_date: backlog.istDate ?? null,
      },
      admission: {
        control_present: backlog.admission.controlPresent,
        halted: backlog.admission.halted,
        halt_reason: backlog.admission.haltReason,
      },
      concurrency: {
        live: backlog.attempts.live,
        live_with_unexpired_lease: backlog.attempts.liveWithUnexpiredLease,
        max_concurrent: backlog.attempts.maxConcurrent,
        oldest_live_age_seconds: backlog.attempts.oldestLiveAgeSeconds,
      },
      engagements_by_state: backlog.engagementsByState,
      appointments: {
        live: backlog.appointments.live,
        overdue: backlog.appointments.overdue,
      },
      // The ingress verdicts stay SPLIT. Collapsing them into one "ignored"
      // number would hide the difference between a stale epoch (fencing working
      // as designed) and an unknown attempt (an ingress talking about a call we
      // have no record of), which are opposite operational signals.
      ingress: {
        ignored_last_24h: backlog.events.ignoredLast24h,
        unknown_attempt_last_24h: backlog.events.unknownAttemptLast24h,
        stale_epoch_last_24h: backlog.events.staleEpochLast24h,
        terminal_last_24h: backlog.events.terminalLast24h,
        unexpected_event_last_24h: backlog.events.unexpectedEventLast24h,
      },
      backlog_unavailable: false,
      identity_holds: identityHolds,
      stuck_terminal_sessions: stuckTerminalSessions,
      residuals: residualBlock(),
      runtime: runtimeBlock,
      inbound: inboundBlock,
    });
  }

  // ══════════════════════════════════════════════════════════════════
  //  GET /halt-state (M045 S5a)
  // ══════════════════════════════════════════════════════════════════
  //
  // The calling-halt switch and nothing else, for the app shell's halt
  // banner, which asks on every page change. `/health` answers the same three
  // fields but counts whole tables to do it (`phone_backlog`) and writes an
  // audit row per call; this reads one row through `phone_due_gate` (0186)
  // and writes NO audit row, because it reads no candidate data: the halt
  // switch is one fleet-wide row (a time, a reason code, an actor), and the
  // test gate the same function returns is dropped here, never sent.
  //
  // It agrees with `/health` field for field, and a test holds it to that for
  // every control-row state: `enabled` is the screening flag; `admission` is
  // null when phone screening is off or the switch cannot be read, and is
  // otherwise `{ control_present, halted, halt_reason }`, where a missing
  // control row reads halted with `halt_unreadable`, exactly as `/health`
  // reports it. `/health` itself stays audited.
  //
  // If `phone_due_gate` cannot be read (0186 not applied, a stale schema
  // cache, a grant) or no gate read was given to this router, the switch is
  // read from `phone_backlog` instead, exactly as `/health` reads it (still
  // no audit row: it is counts and the switch, no candidate data), so the
  // banner never disagrees with `/health` because of the new read.
  router.get('/halt-state', requireRole('interviewer'), async (_req: Request, res: Response) => {
    try {
      // Off: answered with ZERO database work, as every read here is.
      if (!config().screeningEnabled) {
        res.json({ ok: true, enabled: false, admission: null });
        return;
      }
      let admission: { control_present: boolean; halted: boolean; halt_reason: string | null } | null = null;
      if (dueGate !== undefined) {
        try {
          const answer = await dueGate({ now: now() });
          admission = {
            control_present: answer.controlPresent,
            halted: answer.halted,
            halt_reason: answer.haltReason,
          };
        } catch {
          admission = null;
        }
      }
      if (admission === null) {
        try {
          const backlog = await writeStore().backlog({ now: now() });
          admission = backlog.status === 'ok' && backlog.admission
            ? {
              control_present: backlog.admission.controlPresent,
              halted: backlog.admission.halted,
              halt_reason: backlog.admission.haltReason,
            }
            : null;
        } catch {
          // "Could not read the switch" is null, as `/health` reports an
          // unreadable backlog: never a healthy-looking false.
          admission = null;
        }
      }
      res.json({ ok: true, enabled: true, admission });
    } catch {
      res.status(500).json({ ok: false, error: 'phone_read_error' });
    }
  });

  // ══════════════════════════════════════════════════════════════════
  //  POST /appointments — book
  // ══════════════════════════════════════════════════════════════════

  router.post(
    '/appointments',
    requireRole('admin'),
    validateBody(phoneAppointmentCreateSchema),
    async (req: Request, res: Response) => {
      if (refuseIfDisabled(res)) return;
      const body = req.body as { engagement_id: string; starts_at: string; ends_at: string };
      const actorId = req.authUser?.id ?? null;
      try {
        const result = await writeStore().scheduleAppointment({
          engagementId: body.engagement_id,
          startsAt: new Date(body.starts_at),
          endsAt: new Date(body.ends_at),
          // Always `hr_manual`. This route is the manual channel by definition;
          // the other two sources describe events that did not happen here.
          source: 'hr_manual',
          actorId,
          // Null means "refuse if a live appointment already exists". Creating
          // is not rescheduling, and a POST must never silently supersede.
          expectedVersion: null,
          now: now(),
        });
        const status = result.status;
        if (status === 'ok' || status === 'ok_prereqs_pending') {
          const ok = await auditOrFail(req, res, 'resource.create', 201, {
            resource: 'phone_appointment',
            engagement_id: body.engagement_id,
            appointment_id: result.appointmentId ?? null,
            outcome: status,
          });
          if (!ok) return;
          res.status(201).json({
            ok: true,
            appointment_id: result.appointmentId ?? null,
            version: result.version ?? null,
            engagement_state: result.engagementState ?? null,
            // `ok_prereqs_pending` is a SUCCESS with a warning: the slot is
            // real and HR can see it, but the engagement's prerequisites are
            // unmet so nothing will dial it. Collapsing it into `ok` would let
            // an operator believe a call is going to happen at that time.
            prereqs_pending: status === 'ok_prereqs_pending',
            superseded_appointment_id: result.supersededAppointmentId ?? null,
          });
          return;
        }
        // `unknown_status` means the RPC could not be reached or answered with
        // something outside its vocabulary — "we do not know whether it
        // happened", never "it was refused".
        sendRefusal(res, status);
      } catch {
        res.status(500).json({ ok: false, error: 'phone_action_error' });
      }
    },
  );

  /**
   * Cancel an appointment this route created by accident, and report whether
   * it succeeded.
   *
   * This is a COMPENSATION, not an atomic rollback — 0042 has no
   * appointment-addressed reschedule RPC, so the insert has already committed
   * by the time we can tell it should not have happened. `hr_cancelled` is the
   * honest reason: an HR action did create the row and an HR action is undoing
   * it, and the real `actorId` is passed so the pair is attributable to the
   * admin who caused it rather than being stamped `system`.
   *
   * ── WHAT IT DOES *NOT* UNDO, AND WHY THE FIELD IS NAMED NARROWLY ──────
   * The appointment is restored; THE ENGAGEMENT IS NOT. The insert may have
   * promoted the engagement into `scheduled` (0042 L2506-2513 promotes from
   * `eligible`/`in_call`/`reconnecting`/`awaiting_retry`), and
   * `cancel_phone_appointment` then drives it to `eligible` with
   * `next_eligible_at = p_now` (0042 L2626-2634). Neither the original state
   * nor the original pacing stamp comes back, and nothing in 0042 can put them
   * back — an engagement-state restore RPC does not exist and this phase may not
   * write one.
   *
   * That is why the response says `appointment_rolled_back` and not
   * `rolled_back`: claiming a clean rollback here would be claiming something
   * this route cannot do. The consequence is BOUNDED — the per-IST-day index
   * (`uq_phone_attempts_one_per_ist_day`) still refuses another
   * `initial`/`no_answer_retry`/`scheduled` attempt for that day, so no extra
   * dial can be bought — but `next_eligible_at` is exactly what `/health`
   * publishes as the `provider_error_costs_one_ist_day` residual and what
   * `next_eligible_ist` renders, so it may read "eligible now" when the real
   * pacing was tomorrow.
   */
  async function undoUnintendedInsert(
    appointmentId: string | undefined,
    version: number | undefined,
    actorId: string | null,
  ): Promise<boolean> {
    // No id, or no version to fence with, means no safe cancel. A null expected
    // version is the "cancel regardless" this route refuses everywhere else,
    // and it would not be any safer here.
    if (!appointmentId || version === undefined) return false;
    try {
      const undo = await writeStore().cancelAppointment({
        appointmentId,
        reason: 'hr_cancelled',
        actorId,
        expectedVersion: version,
        now: now(),
      });
      return undo.status === 'ok' || undo.status === 'already_cancelled';
    } catch {
      return false;
    }
  }

  // ══════════════════════════════════════════════════════════════════
  //  PATCH /appointments/:id — reschedule
  // ══════════════════════════════════════════════════════════════════

  /**
   * Rescheduling is `schedule_phone_appointment` with an expected version: it
   * supersedes the live row and inserts the new one inside ONE transaction,
   * under the engagement's row lock. There is no cancel-then-book here, because
   * that pair has a window in which the candidate has no slot at all.
   *
   * The RPC addresses the ENGAGEMENT's live appointment, not an appointment id,
   * so this route resolves `:id` first to find the engagement and to refuse a
   * request aimed at a row that is no longer live. That pre-read is for routing
   * and 404s only — the RPC re-checks the version under the lock and remains
   * the authority. `superseded_appointment_id` is therefore returned VERBATIM
   * from the RPC rather than echoed back from the path: if a concurrent write
   * changed which appointment was live, the response says which row was
   * actually superseded instead of asserting the one the caller assumed.
   */
  router.patch(
    '/appointments/:id',
    requireRole('interviewer'),
    validateParams(idParamSchema),
    validateBody(phoneAppointmentPatchSchema),
    async (req: Request, res: Response) => {
      if (refuseIfDisabled(res)) return;
      const id = req.params.id as string;
      const body = req.body as { starts_at: string; ends_at: string; version: number };
      const actorId = req.authUser?.id ?? null;
      try {
        const existing = await readStore().getAppointment(id);
        if (!existing) {
          res.status(404).json({ ok: false, error: 'not_found' });
          return;
        }
        if (existing.status !== 'scheduled' && existing.status !== 'confirmed') {
          res.status(409).json({ ok: false, error: 'not_live' });
          return;
        }
        const result = await writeStore().scheduleAppointment({
          engagementId: existing.engagementId,
          startsAt: new Date(body.starts_at),
          endsAt: new Date(body.ends_at),
          source: 'hr_manual',
          actorId,
          expectedVersion: body.version,
          now: now(),
        });
        const status = result.status;
        if (status === 'ok' || status === 'ok_prereqs_pending') {
          // THE LOST-UPDATE CHECK 0042 CANNOT MAKE.
          //
          // `schedule_phone_appointment` compares `p_expected_version` only
          // when it FINDS a live appointment (0042 L2475-2487); when it finds
          // none it skips the comparison entirely and inserts. So if the row
          // this PATCH addressed was cancelled between the pre-read and the
          // RPC, the version precondition is never evaluated and a reschedule
          // silently becomes a CREATE — resurrecting a slot another admin just
          // cancelled, which is exactly the lost update the version exists to
          // prevent.
          //
          // A reschedule that superseded NOTHING is that case, and it is
          // unambiguous: this route always sends a non-null expected version,
          // so on the intended path the RPC supersedes the live row and returns
          // its id. Undo the insert and answer `version_conflict`.
          //
          // ABSENT is not NULL. The store keeps the two apart, because a key
          // 0042 renamed would otherwise be read as "superseded nothing" and
          // this branch would cancel the appointment it just created on EVERY
          // legitimate reschedule. An absent key is a contract break, not a
          // lost update, and nothing is undone on it.
          if (result.supersededAppointmentId === undefined) {
            res.status(500).json({ ok: false, error: 'phone_rpc_unknown_status' });
            return;
          }
          if (result.supersededAppointmentId === null) {
            const undone = await undoUnintendedInsert(
              result.appointmentId,
              result.version,
              actorId,
            );
            // AUDITED. This path mutated the database twice — an insert and a
            // cancel — and returning 409 without a row would make the only
            // double-mutation on this surface the one that leaves no trace.
            const ok = await auditOrFail(req, res, 'resource.update', 409, {
              resource: 'phone_appointment',
              engagement_id: existing.engagementId,
              appointment_id: result.appointmentId ?? null,
              outcome: 'lost_update_undone',
              appointment_rolled_back: undone,
            });
            if (!ok) return;
            res.status(409).json({
              ok: false,
              error: 'version_conflict',
              appointment_rolled_back: undone,
            });
            return;
          }
          const ok = await auditOrFail(req, res, 'resource.update', 200, {
            resource: 'phone_appointment',
            engagement_id: existing.engagementId,
            appointment_id: result.appointmentId ?? null,
            superseded_appointment_id: result.supersededAppointmentId,
            outcome: status,
          });
          if (!ok) return;
          res.json({
            ok: true,
            appointment_id: result.appointmentId ?? null,
            version: result.version ?? null,
            engagement_state: result.engagementState ?? null,
            prereqs_pending: status === 'ok_prereqs_pending',
            superseded_appointment_id: result.supersededAppointmentId ?? null,
          });
          return;
        }
        sendRefusal(res, status);
      } catch {
        res.status(500).json({ ok: false, error: 'phone_action_error' });
      }
    },
  );

  // ══════════════════════════════════════════════════════════════════
  //  DELETE /appointments/:id — cancel
  // ══════════════════════════════════════════════════════════════════

  router.delete(
    '/appointments/:id',
    requireRole('interviewer'),
    validateParams(idParamSchema),
    validateBody(phoneAppointmentCancelSchema),
    async (req: Request, res: Response) => {
      if (refuseIfDisabled(res)) return;
      const id = req.params.id as string;
      const body = req.body as { reason: string; version: number };
      const actorId = req.authUser?.id ?? null;
      try {
        const result = await writeStore().cancelAppointment({
          appointmentId: id,
          reason: body.reason as never,
          actorId,
          // Required on the wire. The RPC treats null as "cancel regardless",
          // which is precisely the lost update the version column prevents.
          expectedVersion: body.version,
          now: now(),
        });
        const status = result.status;
        // `already_cancelled` is IDEMPOTENT, not an error: the caller asked for
        // a state the row is already in. Reporting 409 would make a retry after
        // a dropped response look like a conflict.
        if (status === 'ok' || status === 'already_cancelled') {
          const ok = await auditOrFail(req, res, 'resource.delete', 200, {
            resource: 'phone_appointment',
            appointment_id: id,
            reason: body.reason,
            outcome: status,
          });
          if (!ok) return;
          res.json({
            ok: true,
            appointment_id: result.appointmentId ?? id,
            version: result.version ?? null,
            already_cancelled: status === 'already_cancelled',
          });
          return;
        }
        sendRefusal(res, status);
      } catch {
        res.status(500).json({ ok: false, error: 'phone_action_error' });
      }
    },
  );

  // ══════════════════════════════════════════════════════════════════
  //  POST /halt — raise the kill switch
  // ══════════════════════════════════════════════════════════════════

  router.post(
    '/halt',
    requireRole('admin'),
    validateBody(phoneHaltSchema),
    async (req: Request, res: Response) => {
      if (refuseIfDisabled(res)) return;
      const reason = (req.body as { reason: PhoneHaltReason }).reason;
      const actorId = req.authUser?.id ?? null;
      try {
        const result = await writeStore().setHalt({ reason, actorId, now: now() });
        if (result.status !== 'ok') {
          sendRefusal(res, result.status);
          return;
        }
        // FAIL CLOSED on a missing field. `set_phone_halt` always returns
        // `already_halted`; if it ever did not, "unknown" is reported as "a
        // halt was already in force" — the reading that claims the least
        // about what THIS call changed.
        const alreadyHalted = result.alreadyHalted ?? true;
        // THE REASON IN FORCE, as the substrate reports it — never the one
        // requested. Since 0110 a stronger reason escalates the halt and a
        // weaker one changes nothing, so an admin who asks for
        // `operator_pause` during a `legal_hold` must be told `legal_hold`.
        // Echoing the request would say "only a pause is up" about a legal
        // hold. A substrate that did not report it (pre-0110, or drift)
        // answers null — "not known" — rather than a guess.
        const reasonInForce = result.haltReason ?? null;
        // NO compensation. See `auditOrFail` — lifting a kill switch because
        // our own audit sink failed is a fail-open on the one control that
        // exists to stop calls, the halt is already durably audited by
        // `set_phone_halt`'s own row, and another admin may already be relying
        // on the stop.
        const ok = await auditOrFail(req, res, 'resource.update', 200, {
          resource: 'phone_control',
          action: 'halt_set',
          // `reason` keeps its historical meaning (what was REQUESTED), matching
          // the `reason` key of set_phone_halt's own audit row.
          reason,
          reason_in_force: reasonInForce,
          reason_escalated: result.reasonEscalated ?? null,
          already_halted: alreadyHalted,
        });
        if (!ok) return;
        res.json({
          ok: true,
          halted: true,
          already_halted: alreadyHalted,
          reason: reasonInForce,
          requested_reason: reason,
        });
      } catch {
        res.status(500).json({ ok: false, error: 'phone_action_error' });
      }
    },
  );

  // ══════════════════════════════════════════════════════════════════
  //  POST /halt/clear — lower it
  // ══════════════════════════════════════════════════════════════════

  /**
   * The reason on the body must NAME the halt currently in force.
   *
   * 0042 defines no "why I am resuming" vocabulary and this phase may not add
   * one; a second, API-owned vocabulary would have nothing keeping it honest.
   * Requiring the EXISTING reason instead turns the field from a formality into
   * a check against CARELESSNESS — an admin who has not looked at why the
   * dialer was stopped does not restart it by reflex — and it gives the
   * audit-failure path a reason it VERIFIED rather than one it guessed.
   *
   * It is deliberately NOT a secret and must not be described as one: the
   * vocabulary has five members and a wrong guess returns a distinguishing
   * `halt_reason_mismatch`, so brute force costs five requests. What it buys is
   * that every one of those attempts is AUDITED and rate-limited — guessing
   * leaves a trail instead of being free.
   *
   * Since 0110 the reason on the row is the MOST RESTRICTIVE one raised while
   * the halt has been in force, not the first. A legal hold raised during an
   * operator pause therefore makes an `operator_pause` clear a 409 here, and
   * Mission Control's Resume (which only ever names `operator_pause`) cannot
   * lift it.
   *
   * RESIDUAL — this is time-of-check-to-time-of-use. `phone_control` carries no
   * version column and `clear_phone_halt` takes no expected reason, so a halt
   * ESCALATED between the control read below and `clear_phone_halt` (a
   * window of one round trip) is lifted along with the reason this route
   * verified. Closing it needs a compare-and-clear in SQL, i.e. a signature
   * change to `clear_phone_halt`. The compensating re-halt on an audit
   * failure is the safe direction under 0110: `set_phone_halt` escalates, so
   * if a stronger halt landed after our clear, re-halting with the verified
   * reason cannot downgrade it.
   */
  router.post(
    '/halt/clear',
    requireRole('admin'),
    validateBody(phoneHaltClearSchema),
    async (req: Request, res: Response) => {
      if (refuseIfDisabled(res)) return;
      const reason = (req.body as { reason: PhoneHaltReason }).reason;
      const actorId = req.authUser?.id ?? null;
      try {
        // Read the control state BEFORE clearing. A halt we cannot describe is
        // a halt we must not lift.
        const before = await writeStore().backlog({ now: now() });
        if (before.status !== 'ok' || !before.admission) {
          res.status(503).json({ ok: false, error: 'halt_state_unavailable' });
          return;
        }
        if (!before.admission.controlPresent) {
          // The singleton is missing. 0042 reads that as halted and refuses to
          // invent a cleared row; so does this route.
          res.status(503).json({ ok: false, error: 'halt_unreadable' });
          return;
        }
        const priorReason = before.admission.haltReason;
        if (before.admission.halted && priorReason !== reason) {
          // AUDITED. A refusal that left no trace would make guessing the
          // reason free; the previous reason is deliberately NOT recorded here,
          // so the row proves an attempt happened without handing the answer to
          // whoever later reads the log.
          const refusalAudited = await auditOrFail(req, res, 'resource.update', 409, {
            resource: 'phone_control',
            action: 'halt_clear_refused',
            outcome: 'halt_reason_mismatch',
          });
          if (!refusalAudited) return;
          res.status(409).json({ ok: false, error: 'halt_reason_mismatch' });
          return;
        }

        const result = await writeStore().clearHalt({ actorId, now: now() });
        if (result.status !== 'ok') {
          // A missing singleton is an operational unavailability, not a client
          // error — 0042 refuses to invent a cleared row and so does this.
          if (result.status === 'halt_unreadable') {
            res.status(503).json({ ok: false, error: 'halt_unreadable' });
            return;
          }
          // 0114 (C10b). `clear_phone_halt` refuses a NULL actor before any
          // write. This route is admin-only and always passes the admin's id,
          // so reaching this is OUR defect (a lost auth context), never the
          // client's: a 500, not the 409 every other refusal maps to. Nothing
          // was cleared, so there is nothing to compensate.
          if (result.status === 'actor_required') {
            res.status(500).json({ ok: false, error: 'phone_halt_actor_required' });
            return;
          }
          sendRefusal(res, result.status);
          return;
        }
        // A missing field falls back to the control row we ALREADY read, which
        // is a real fact rather than a guess — defaulting to false would skip
        // the compensating re-halt and leave the dialer running unaudited.
        const wasHalted = result.wasHalted ?? before.admission.halted;
        const ok = await auditOrFail(
          req,
          res,
          'resource.update',
          200,
          {
            resource: 'phone_control',
            action: 'halt_cleared',
            previous_reason: priorReason,
            was_halted: wasHalted,
          },
          async () => {
            // Restore the halt we just lifted, with the reason we verified
            // against the control row. If it was not halted, our clear was a
            // no-op and there is nothing to put back.
            if (!wasHalted) return false;
            const undo = await writeStore().setHalt({ reason, actorId, now: now() });
            return undo.status === 'ok';
          },
        );
        if (!ok) return;
        res.json({ ok: true, halted: false, was_halted: wasHalted, previous_reason: priorReason });
        // M045 S3: the dialler may dial again; wake the due pass after the
        // answer. Synchronous, never throws, and a no-op unless LOOP_WAKE_MODE
        // and PHONE_WAKE_MODE are both on.
        wake('phone:due');
      } catch {
        res.status(500).json({ ok: false, error: 'phone_action_error' });
      }
    },
  );

  // ══════════════════════════════════════════════════════════════════
  //  SUPPRESSIONS — the do-not-call list (0094)
  // ══════════════════════════════════════════════════════════════════
  //
  // `phone_suppressions` has been read by `admit_phone_attempt` since 0042 and
  // had no writer anywhere: zero rows, no route, no RPC. While
  // `PHONE_DIAL_ALLOWLIST` was the gate that hardly mattered, because a number
  // absent from the allowlist could not be dialled either way. Under
  // `PHONE_DIAL_SCOPE=pipeline` it is the ONLY "never call this person"
  // mechanism there is, which is why these three routes ship in the same
  // change as the flag rather than after it.
  //
  // NO NUMBER CROSSES THIS BOUNDARY, in either direction. The candidate is
  // named by id in the path; the RPC reads `phone_e164` from the candidate row
  // and digests it in SQL. The reads below return a boolean and two
  // closed-vocabulary strings — never the digest, which the module header
  // names among the things that may not cross.
  //
  // A missing store seam is a 503, never a silent success: `PhoneStores`
  // declares these optional so the many hand-written test doubles keep
  // compiling, and reporting `ok` when nothing was recorded would be the worst
  // possible failure for a do-not-call promise.

  const suppressionStore = (): {
    suppress: NonNullable<PhoneStores['suppressCandidatePhone']>;
    release: NonNullable<PhoneStores['releaseCandidatePhoneSuppression']>;
    state: NonNullable<PhoneStores['phoneSuppressionState']>;
  } | null => {
    const store = writeStore();
    if (!store.suppressCandidatePhone
      || !store.releaseCandidatePhoneSuppression
      || !store.phoneSuppressionState) return null;
    return {
      suppress: store.suppressCandidatePhone.bind(store),
      release: store.releaseCandidatePhoneSuppression.bind(store),
      state: store.phoneSuppressionState.bind(store),
    };
  };

  /** GET /suppressions/:candidateId — is this line on the list, and why. */
  router.get(
    '/suppressions/:candidateId',
    requireRole('interviewer'),
    validateParams(phoneCandidateIdParamSchema),
    async (req: Request, res: Response) => {
      if (refuseIfDisabled(res)) return;
      const candidateId = req.params.candidateId as string;
      const store = suppressionStore();
      if (!store) {
        res.status(503).json({ ok: false, error: 'phone_suppression_unavailable' });
        return;
      }
      try {
        const result = await store.state({ candidateId });
        if (result.status !== 'ok') {
          sendRefusal(res, result.status);
          return;
        }
        // AUDITED, like every other read on this surface. Asking whether a
        // named person is on the do-not-call list is a per-person compliance
        // read, and it was the only read here that left no trace. Best-effort
        // in the same way the sibling reads are: a read is not undone by a
        // bookkeeping failure, so it does not use `auditOrFail`.
        await recordAudit(req, 'resource.read', 200, {
          metadata: { resource: 'phone_suppression', candidate_id: candidateId },
        }).catch(() => undefined);
        res.json({
          ok: true,
          candidate_id: candidateId,
          suppressed: result.suppressed ?? false,
          owned: result.owned ?? false,
          reason: result.reason ?? null,
          source: result.source ?? null,
          created_at: result.createdAt ?? null,
        });
      } catch {
        res.status(500).json({ ok: false, error: 'phone_action_error' });
      }
    },
  );

  /** POST /suppressions/:candidateId — never call this line again. */
  router.post(
    '/suppressions/:candidateId',
    requireRole('admin'),
    validateParams(phoneCandidateIdParamSchema),
    validateBody(phoneSuppressionCreateSchema),
    async (req: Request, res: Response) => {
      if (refuseIfDisabled(res)) return;
      const candidateId = req.params.candidateId as string;
      const body = req.body as PhoneSuppressionCreateInput;
      const actorId = req.authUser?.id ?? null;
      const store = suppressionStore();
      if (!store) {
        res.status(503).json({ ok: false, error: 'phone_suppression_unavailable' });
        return;
      }
      try {
        const result = await store.suppress({
          candidateId,
          reason: body.reason,
          source: body.source,
          actorId,
          now: now(),
        });
        if (result.status !== 'ok') {
          sendRefusal(res, result.status);
          return;
        }
        const alreadySuppressed = result.alreadySuppressed ?? false;
        // NO COMPENSATION on an audit failure, and the reasoning is the halt's:
        // undoing a suppression because our own audit sink failed would lift a
        // do-not-call promise on the strength of a bookkeeping error, in the
        // direction that causes calls. The RPC writes its own audit row, so
        // the act is durably recorded regardless of what happens here.
        const dialsStopped = result.dialsStopped ?? 0;
        const ok = await auditOrFail(req, res, 'resource.create', 200, {
          resource: 'phone_suppression',
          candidate_id: candidateId,
          reason: body.reason,
          source: body.source,
          already_suppressed: alreadySuppressed,
          dials_stopped: dialsStopped,
        });
        if (!ok) return;
        res.json({
          ok: true,
          candidate_id: candidateId,
          suppressed: true,
          already_suppressed: alreadySuppressed,
          dials_stopped: dialsStopped,
        });
      } catch {
        res.status(500).json({ ok: false, error: 'phone_action_error' });
      }
    },
  );

  /** DELETE /suppressions/:candidateId — lift it. */
  router.delete(
    '/suppressions/:candidateId',
    requireRole('admin'),
    validateParams(phoneCandidateIdParamSchema),
    async (req: Request, res: Response) => {
      if (refuseIfDisabled(res)) return;
      const candidateId = req.params.candidateId as string;
      const actorId = req.authUser?.id ?? null;
      const store = suppressionStore();
      if (!store) {
        res.status(503).json({ ok: false, error: 'phone_suppression_unavailable' });
        return;
      }
      try {
        const result = await store.release({ candidateId, actorId, now: now() });
        // `not_suppressed` is deliberately NOT folded into success the way
        // `already_cancelled` is on the calendar. This direction can cause a
        // call: an operator who believes they lifted a suppression that was
        // never there has a wrong model of who is about to be rung, and 409
        // makes them look.
        if (result.status !== 'ok') {
          sendRefusal(res, result.status);
          return;
        }
        const releasedReason = result.releasedReason ?? null;
        const releasedSource = result.releasedSource ?? null;
        const ok = await auditOrFail(
          req, res, 'resource.delete', 200,
          {
            resource: 'phone_suppression',
            candidate_id: candidateId,
            released: result.released ?? 0,
            released_reason: releasedReason,
            released_source: releasedSource,
          },
          async () => {
            // COMPENSATED, and deliberately the OPPOSITE of the POST above.
            // The no-compensation rule protects a do-not-call promise from
            // being lifted by our own audit failure — on THIS verb the row is
            // already gone, so not compensating is what lifts it. Re-suppress
            // with the reason we just destroyed, so a failed release leaves
            // the person no more dialable than before it started.
            //
            // Reported to the caller as `rolled_back`. Without this, a retry
            // would answer 409 `not_suppressed` — telling an operator nothing
            // was there while the person was dialable.
            if (!releasedReason || !releasedSource) return false;
            const undo = await store.suppress({
              candidateId,
              reason: releasedReason,
              source: releasedSource,
              actorId,
              now: now(),
            });
            return undo.status === 'ok';
          },
        );
        if (!ok) return;
        res.json({
          ok: true,
          candidate_id: candidateId,
          suppressed: false,
          released: result.released ?? 0,
          released_reason: releasedReason,
          released_source: releasedSource,
        });
      } catch {
        res.status(500).json({ ok: false, error: 'phone_action_error' });
      }
    },
  );

  return router;
}

/** Default router instance (production wiring). */
export const phoneApiRouter = createPhoneApiRouter();
