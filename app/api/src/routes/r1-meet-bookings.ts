/**
 * The HR read of R1-over-Meet bookings (M034 S05, dark): what S10's page lists.
 *
 *   GET /api/interview-rounds/meet-bookings        one keyset page, by slot start
 *   GET /api/interview-rounds/meet-bookings/:id    one booking
 *   PUT /api/interview-rounds/meet-bookings/:id/staff-trial   mark or unmark a staff trial (M044 S01)
 *
 * DARK. While Meet is off (`r1MeetActive`: R1_ENABLED and a valid R1_MEET_ENABLED configuration)
 * nothing is read: the list answers 200 `{ meet_enabled: false, bookings: [], next_cursor: null }`
 * and the detail 404 `not_found`. A 200 rather than an error, so the page can show a calm "Meet
 * scheduling is off" with no error handling and a polled page raises no 503 noise; the detail is a
 * 404 because, as far as this API is concerned, no booking exists while Meet is off. The checks that
 * need no database (the caller's account, the query, the id) still answer first.
 *
 * WHO SEES WHAT. Viewer and above (`requireRole('viewer')`), by the rule of the R1 video, applied as
 * a filter on the read (`lib/r1/meet/bookings-read.ts`): admin and viewer every booking, an
 * interviewer only one whose candidate they own, an inactive account nobody (403 `access_denied`,
 * recorded like the R1 queue's refusal). A list read, so a successful read is not audited, as the
 * queue is not.
 *
 * WHAT LEAVES. Thirteen fields: id, candidate_id, round_id, status, reason, start_at, end_at,
 * created_at, updated_at, version, source (`ashby` or `public_page`, M035), staff_trial and
 * video_source (0172, M044 S01). Never the Meet URL, a ticket field, an Ashby id, the attester, the
 * Recall bot, the session, the profile, or a calendar, manage or request column of 0143. Every answer
 * is `Cache-Control: no-store`.
 *
 * THE STAFF-TRIAL MARKER (M044 S01). Admin only (`requireRole('admin')`, and active). The body is
 * exactly `{ "staff_trial": true | false }`. It changes while the booking has no bot, or while its bot
 * is scheduled and not yet sent to the call; with `R1_MEET_VIDEO_SOURCE=staff` and video on, a change
 * that alters what that bot records replaces it (lib/r1/meet/staff-trial.ts: the public move's release,
 * `set_bot('replace')`, then the ensure_bot job). Otherwise 409 `{ error: 'staff_trial_locked', reason }`
 * and nothing changes. 200 answers the booking as the detail does, plus `changed` and `bot_replaced`;
 * asking for the value it already has is 200 `changed: false` and writes nothing. Every change of the
 * marker is audited once (`resource.update`, resource `r1_meet_booking_staff_trial`, the booking id,
 * the new value and whether the bot was replaced; fail-closed, so an audit that cannot be written
 * answers 500). While Meet is off it is 404 `not_found`, like the detail.
 *
 * WHY NOT UNDER /api/r1. `/api/r1/*` is the public candidate surface by repo contract: every route
 * there is mounted on the candidate router and public by exact path (`r1-openapi-contract.test.ts`),
 * and the candidate per-IP limiter covers all of it. These are staff reads, so they sit with the R1
 * queue under `/api/interview-rounds`, behind recruiter authentication and that prefix's per-user
 * limiter.
 */

import type { SupabaseClient } from '@supabase/supabase-js';
import { Router, type Request, type Response } from 'express';
import { createRecallClient } from '../integrations/recall/client.js';
import { Queue } from '../lib/queue/index.js';
import { PgAdapter } from '../lib/queue/pg-adapter.js';
import { supabase } from '../lib/supabase.js';
import { requireRole } from '../lib/rbac.js';
import { auditAccessDenied, recordAudit } from '../lib/audit.js';
import { getR1Config } from '../lib/r1/config.js';
import { getR1MeetConfig, getR1MeetPublicConfig, r1MeetActive } from '../lib/r1/meet/config.js';
import { R1_MEET_QUEUE, type R1MeetJobSpec } from '../lib/r1/meet/jobs.js';
import {
  createR1MeetLog,
  r1MeetRecallClientLogger,
  type R1MeetLog,
  type R1MeetReleasePort,
} from '../lib/r1/meet/recall-actions.js';
import {
  parseR1MeetBookingsQuery,
  readR1MeetBooking,
  readR1MeetBookings,
} from '../lib/r1/meet/bookings-read.js';
import {
  R1_MEET_STAFF_TRIAL_DEFAULT_CUTOFF_MINUTES,
  setR1MeetStaffTrial,
  type R1MeetStaffTrialDeps,
} from '../lib/r1/meet/staff-trial.js';
import type { R1StaffActor } from '../lib/r1/recording/access.js';
import { toCanonicalUuid } from '../lib/r1/recording/keys.js';

export interface R1MeetBookingsRouterDeps {
  /** The service-role client. Tests pass a double. */
  readonly db?: typeof supabase;
  /** Whether Meet is active. Defaults to `r1MeetActive(getR1Config(), getR1MeetConfig())`, read per request. */
  readonly meetActive?: () => boolean;
  /** M044 S01, the staff-trial replace: the release-only Recall port (null = not configured). */
  readonly recall?: () => R1MeetReleasePort | null;
  /** The existing queue (the ensure_bot job). */
  readonly enqueue?: (spec: R1MeetJobSpec) => Promise<void>;
  readonly log?: R1MeetLog;
  readonly now?: () => number;
  /** Where the video settings are read; process.env by default, per request. */
  readonly env?: () => NodeJS.ProcessEnv;
  /** The move's cutoff in minutes; R1_MEET_PUBLIC_MANAGE_CUTOFF_MINUTES (default 30) by default. */
  readonly cutoffMinutes?: () => number;
}

/** The public move's cutoff, as its configuration reads it; its default while that is off or invalid. */
function moveCutoffMinutes(): number {
  try {
    const pub = getR1MeetPublicConfig();
    return pub.status === 'on' ? pub.manageCutoffMinutes : R1_MEET_STAFF_TRIAL_DEFAULT_CUTOFF_MINUTES;
  } catch {
    return R1_MEET_STAFF_TRIAL_DEFAULT_CUTOFF_MINUTES;
  }
}

function staffActor(req: Request): R1StaffActor {
  const user = req.authUser!;
  return { id: user.id, appRole: user.appRole, active: user.active };
}

async function refuseInactive(req: Request, res: Response): Promise<void> {
  await auditAccessDenied(req, 'r1_meet_bookings_access_denied').catch(() => undefined);
  res.status(403).json({ error: 'access_denied' });
}

export function createR1MeetBookingsRouter(deps: R1MeetBookingsRouterDeps = {}): Router {
  const router = Router();
  const db = (): typeof supabase => deps.db ?? supabase;
  const meetActive = deps.meetActive ?? (() => r1MeetActive(getR1Config(), getR1MeetConfig()));
  let builtLog: R1MeetLog | undefined = deps.log;
  const log = (): R1MeetLog => (builtLog ??= createR1MeetLog());
  let queue: Queue | null = null;
  const staffTrialDeps = (): R1MeetStaffTrialDeps => ({
    db: db(),
    now: deps.now ?? Date.now,
    env: deps.env ? deps.env() : process.env,
    cutoffMinutes: deps.cutoffMinutes ? deps.cutoffMinutes() : moveCutoffMinutes(),
    recall: deps.recall ?? ((): R1MeetReleasePort | null => {
      const meet = getR1MeetConfig();
      if (!meet.enabled) return null;
      return createRecallClient({ apiKey: meet.recall.apiKey, baseUrl: meet.recall.baseUrl, logger: r1MeetRecallClientLogger(log()) });
    }),
    enqueue: deps.enqueue ?? (async (spec: R1MeetJobSpec): Promise<void> => {
      queue ??= new Queue(new PgAdapter(db() as unknown as SupabaseClient), { defaultMaxAttempts: 5 });
      await queue.enqueue(R1_MEET_QUEUE, spec.payload, { dedupKey: spec.dedupKey, maxAttempts: spec.maxAttempts });
    }),
    log: log(),
  });

  router.get('/interview-rounds/meet-bookings', requireRole('viewer'), async (req, res, next) => {
    try {
      res.setHeader('Cache-Control', 'no-store');
      const actor = staffActor(req);
      if (!actor.active) return refuseInactive(req, res);
      const query = parseR1MeetBookingsQuery(req.query);
      if (!query) return void res.status(400).json({ error: 'invalid_query' });
      if (!meetActive()) return void res.json({ meet_enabled: false, bookings: [], next_cursor: null });
      const result = await readR1MeetBookings(db(), actor, query);
      if (result.kind === 'forbidden') return refuseInactive(req, res);
      if (result.kind === 'unavailable') return void res.status(503).json({ error: 'service_unavailable' });
      res.json({ meet_enabled: true, bookings: result.bookings, next_cursor: result.nextCursor });
    } catch (error) {
      next(error);
    }
  });

  router.get('/interview-rounds/meet-bookings/:id', requireRole('viewer'), async (req, res, next) => {
    try {
      res.setHeader('Cache-Control', 'no-store');
      const actor = staffActor(req);
      if (!actor.active) return refuseInactive(req, res);
      const bookingId = toCanonicalUuid(req.params.id);
      if (!bookingId) return void res.status(400).json({ error: 'invalid_id' });
      if (!meetActive()) return void res.status(404).json({ error: 'not_found' });
      const result = await readR1MeetBooking(db(), actor, bookingId);
      if (result.kind === 'forbidden') return refuseInactive(req, res);
      if (result.kind === 'not_found') return void res.status(404).json({ error: 'not_found' });
      if (result.kind === 'unavailable') return void res.status(503).json({ error: 'service_unavailable' });
      res.json(result.booking);
    } catch (error) {
      next(error);
    }
  });

  router.put('/interview-rounds/meet-bookings/:id/staff-trial', requireRole('admin'), async (req, res, next) => {
    try {
      res.setHeader('Cache-Control', 'no-store');
      const actor = staffActor(req);
      if (!actor.active) return refuseInactive(req, res);
      const bookingId = toCanonicalUuid(req.params.id);
      if (!bookingId) return void res.status(400).json({ error: 'invalid_id' });
      const staffTrial = staffTrialBody(req.body);
      if (staffTrial === null) return void res.status(400).json({ error: 'invalid_body' });
      if (!meetActive()) return void res.status(404).json({ error: 'not_found' });
      const result = await setR1MeetStaffTrial(staffTrialDeps(), actor, bookingId, staffTrial);
      if (result.kind === 'forbidden') return refuseInactive(req, res);
      if (result.kind === 'not_found') return void res.status(404).json({ error: 'not_found' });
      if (result.kind === 'locked') return void res.status(409).json({ error: 'staff_trial_locked', reason: result.reason });
      if (result.kind === 'unavailable') return void res.status(503).json({ error: 'service_unavailable' });
      if (result.changed) {
        // Fail-closed: a change whose audit row cannot be written answers 500 (the repo's rule).
        await recordAudit(req, 'resource.update', 200, {
          metadata: {
            resource: 'r1_meet_booking_staff_trial',
            booking_id: bookingId,
            staff_trial: staffTrial,
            bot_replaced: result.botReplaced,
          },
        });
      }
      res.json({ ...result.booking, changed: result.changed, bot_replaced: result.botReplaced });
    } catch (error) {
      next(error);
    }
  });

  return router;
}

/** `true` or `false` from a body of exactly `{ staff_trial: <boolean> }`, else null. */
function staffTrialBody(body: unknown): boolean | null {
  if (typeof body !== 'object' || body === null || Array.isArray(body)) return null;
  const keys = Object.keys(body);
  if (keys.length !== 1 || keys[0] !== 'staff_trial') return null;
  const value = (body as Record<string, unknown>).staff_trial;
  return typeof value === 'boolean' ? value : null;
}

export const r1MeetBookingsRouter = createR1MeetBookingsRouter();
