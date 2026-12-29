import express from 'express';
import cors from 'cors';
import { env } from './lib/env.js';
import { correlationMiddleware } from './lib/correlation.js';
import { rolesRouter } from './routes/roles.js';
import { resumesRouter } from './routes/resumes.js';
import { candidatesRouter } from './routes/candidates.js';
import { screeningRouter } from './routes/screening.js';
import { assessRouter, workerAssessRouter } from './routes/assess.js';
import { phoneWorkerRouter } from './routes/phone-worker.js';
import { phoneInboundServerRouter } from './routes/phone-inbound-server.js';
import { voiceWorkerRouter } from './routes/voice-worker.js';
import { livekitRouter } from './routes/livekit.js';
import { invitesRouter } from './routes/invites.js';
import { recordingsRouter } from './routes/recordings.js';
import { dsarRouter } from './routes/dsar.js';
import { consentRouter } from './routes/consent.js';
import { createCspReports, isCspReport } from './routes/csp.js';
import { adminRouter } from './routes/admin.js';
import { funnelRouter } from './routes/funnel.js';
import { impactRouter } from './routes/impact.js';
import { bucketsRouter } from './routes/buckets.js';
import { taPendingAgentRouter } from './routes/ta-pending-agent.js';
import { bucketNotificationsRouter } from './routes/bucket-notifications.js';
import { calibrationCandidateRouter, calibrationRouter, taFeedbackStatusRouter } from './routes/calibration.js';
import { statusRouter } from './routes/status.js';
import { meRouter } from './routes/me.js';
import { notesRouter } from './routes/notes.js';
import { reviewMarksRouter } from './routes/review-marks.js';
import { candidateConsentRouter } from './routes/candidate-consent.js';
import { notificationsRouter } from './routes/notifications.js';
import { dashboardRouter } from './routes/dashboard.js';
import { exportRouter } from './routes/export.js';
import { appealsRouter } from './routes/appeals.js';
import { ashbyWebhookRouter } from './routes/ashby-webhook.js';
import { phoneWebhookRouter } from './routes/phone-webhook.js';
import { plivoWebhookRouter } from './routes/plivo-webhook.js';
import { plivoCallbackRouter } from './integrations/plivo-callback/router.js';
import { recallWebhookRouter } from './routes/recall-webhook.js';
import { whatsappWebhookRouter } from './routes/whatsapp-webhook.js';
import { whatsappStaffRouter } from './routes/whatsapp-staff.js';
import { whatsappStaffReplyRouter } from './routes/whatsapp-staff-reply.js';
import { whatsappKnowledgeRouter } from './routes/whatsapp-knowledge.js';
import { SOURCE_READS_PER_HOUR, whatsappSourcesRouter } from './routes/whatsapp-sources.js';
import { ashbyPartnerRouter } from './integrations/ashby-partner/routes.js';
import { ashbyMissionControlRouter } from './routes/ashby-mission-control.js';
import { ashbyReviewRouter } from './routes/ashby-review.js';
import { phoneApiRouter } from './routes/phone.js';
import { r1Router, r1InternalRouter } from './routes/r1.js';
import { r1RecordingInternalRouter, r1RecordingStaffRouter } from './routes/r1-recording.js';
import { r1IntegrityInternalRouter } from './routes/r1-integrity.js';
import { R1_INTEGRITY_UTTERANCES_BODY_LIMIT, r1IntegrityUtterancesRouter } from './routes/r1-integrity-utterances.js';
import { r1IntegrityStaffRouter } from './routes/r1-integrity-staff.js';
import { r1HrRouter } from './routes/r1-hr.js';
import { r1BotsRouter } from './routes/r1-bots.js';
import { r1StructuredInternalRouter } from './routes/r1-structured-internal.js';
import { r1CandidateRouter } from './routes/r1-candidate.js';
import { r1MeetBookingsRouter } from './routes/r1-meet-bookings.js';
import {
  createR1BookBoundary,
  createR1BookRouter,
  r1BookBodyParser,
  r1BookBoundary,
  r1BookRouter,
  type R1BookRouterDeps,
} from './routes/r1-book.js';
import { ashbyCandidateWorkflowRouter } from './routes/ashby-candidate-workflow.js';
import { scorecardsRouter } from './routes/scorecards.js';
import { createHikuRouter } from './routes/hiku.js';
import { createHikuActionsRouter } from './routes/hiku-actions.js';
import { createHikuAttachmentsRouter } from './routes/hiku-attachments.js';
import { createHikuPicturesRouter } from './routes/hiku-pictures.js';
import { createHikuReportsRouter } from './routes/hiku-reports.js';
import { createHikuDocumentsRouter } from './routes/hiku-documents.js';
import { createHikuReadsRouter } from './routes/hiku-reads.js';
import { createHikuMineRouter } from './routes/hiku-mine.js';
import { createHikuWritesRouter } from './routes/hiku-writes.js';
import { createHikuFeedbackRouter } from './routes/hiku-feedback.js';
import type { HikuRuntimeHandle } from './lib/hiku/runtime.js';
import { hikuTicketGate } from './lib/hiku-ticket.js';
import {
  malformedJsonHandler,
  oversizedJsonHandler,
  multerErrorHandler,
  zodErrorHandler,
  finalErrorHandler,
} from './lib/validation.js';
import {
  createLiveLocalAuthPath,
  createRequireAuth,
  isPublicRoute,
  setAuthSupabaseClient,
  type AccessResolver,
  type LocalAuthPath,
  type MembershipResolver,
  type TokenVerifier,
} from './lib/auth.js';
import { createSupabaseJwtVerifier, readAuthVerifyMode, type LocalTokenVerify } from './lib/jwt-verify.js';
import { readAuthCacheTtlMs } from './lib/auth-cache.js';
import {
  createServerTimingMiddleware,
  helloRegion,
  markAuthEnd,
  markAuthStart,
  serverTimingEnabled,
  serverTimingReenter,
} from './lib/server-timing.js';
import { readSlowRequestLogMs } from './lib/slow-log.js';
import {
  createDefaultSharedAccessResolver,
  createSharedPrincipalCheck,
  type SharedAccessResolver,
} from './lib/shared-viewer.js';
import { sharedViewerGate } from './lib/shared-viewer-routes.js';
import { retiredSessionRoutesGuard } from './lib/legacy-browser-screening.js';
import { createRateLimitMiddleware, perCallerRateLimits, type RateLimitConfig } from './lib/rate-limit.js';
import { createCallerRateLimit, isWorkerRequest } from './lib/caller-rate-limit.js';
import {
  createR1MeetExchangeRateLimit,
  createR1MeetTileReportRateLimit,
  createR1RateLimit,
  createR1StartRateLimit,
} from './lib/r1/rate-limit.js';
import { viewerReadOnly } from './lib/rbac.js';
import { supabase } from './lib/supabase.js';
import { setAuditSink, createDbAuditSink } from './lib/audit.js';

export interface CreateAppOptions {
  /** Override NODE_ENV for testing. Defaults to process.env.NODE_ENV. */
  nodeEnv?: string;
  /** Override WEB_ORIGIN for isolated CORS tests. */
  webOrigin?: string;
  /**
   * Injected auth dependencies for the token verifier.
   * When provided, the middleware uses this instead of the live Supabase Auth
   * client — enabling DI test seams without a live provider.
   */
  authDeps?: {
    getUser?: TokenVerifier;
    resolveMembership?: MembershipResolver;
    resolveAccess?: AccessResolver;
    /**
     * M039: the shared viewer decision the global requireAuth asks when the allowlist denies. Live
     * (no authDeps) uses the 0157 RPC; with injected deps there is no shared viewer unless this is
     * given; with only `getUser` (the legacy seam) there never is one.
     */
    resolveShared?: SharedAccessResolver;
  };
  /**
   * M045 S7 (testing only): the local sign-in check's parts (token verifier, read-only access check,
   * cache). When given, the global requireAuth uses the local path with them whatever
   * AUTH_VERIFY_MODE says; the remote fallback is still built from `authDeps` (or live when absent).
   * Production leaves it unset: the local path then exists only with AUTH_VERIFY_MODE=local and no
   * `authDeps`.
   */
  authLocal?: LocalAuthPath;
  /** Test seam: how the request limit recognises a signed-in person (lib/caller-rate-limit.ts). */
  rateLimitVerify?: LocalTokenVerify;
  /**
   * Injected audit sink override (for testing).
   * When provided, replaces the default DB-backed sink.
   */
  auditSinkOverride?: (entry: any) => Promise<void> | void;
  /**
   * Injected ports for the public booking link (testing only): the boundary and the router are
   * then built from these, sharing one clock. Production uses the module instances.
   */
  r1BookDeps?: R1BookRouterDeps;
  /**
   * Ask Hiku (M047, dark): the runtime index.ts builds once per process, or null. Only when it is
   * given are /api/hiku, its rate limiters and the `/api/me` hiku flag mounted; absent or null (the
   * default, and always while HIKU_ENABLED is unset) the app is exactly what it was before.
   */
  hiku?: HikuRuntimeHandle | null;
}

/**
 * Parse a WEB_ORIGIN entry into a canonical origin (scheme://host:port).
 * Returns undefined when the entry contains path, query, hash, credentials,
 * or is otherwise not a clean http/https origin.
 */
function parseOrigin(raw: string): string | undefined {
  try {
    const u = new URL(raw.trim());
    if (u.protocol !== 'http:' && u.protocol !== 'https:') return undefined;
    if (u.username || u.password) return undefined;
    if (u.pathname !== '/' && u.pathname !== '') return undefined;
    if (u.search || u.hash) return undefined;
    // Use URL.origin: default ports (80 / 443) are omitted per the URL Standard.
    return u.origin;
  } catch {
    return undefined;
  }
}

function boundedInt(raw: string | undefined, fallback: number, min: number, max: number): number {
  if (!raw || !/^\d+$/.test(raw)) return fallback;
  const parsed = Number(raw);
  return Number.isSafeInteger(parsed) && parsed >= min && parsed <= max ? parsed : fallback;
}

export function createApp(opts: CreateAppOptions = {}) {
  const app = express();
  const nodeEnv = opts.nodeEnv ?? process.env.NODE_ENV;

  // Validate NODE_ENV against the restricted set.
  if (nodeEnv && nodeEnv !== 'development' && nodeEnv !== 'test' && nodeEnv !== 'production') {
    throw new Error('NODE_ENV must be "development", "test", or "production".');
  }
  const webOriginRaw = opts.webOrigin ?? env.webOrigin;

  // Suppress Express fingerprinting.
  app.disable('x-powered-by');

  // ── M045 S7 (2A): Server-Timing (auth, db, app) and X-Hello-Region, staff answers only ──
  // First, so it times the whole request. The headers go only on answers to requests the global
  // sign-in check let through (never public routes, auth refusals, webhooks or worker routes).
  // Numbers and a region code only (lib/server-timing.ts). Off unless SERVER_TIMING=on.
  // The same numbers make the one log line of a request slower than SLOW_REQUEST_LOG_MS (lib/slow-log.ts).
  app.use(createServerTimingMiddleware({ enabled: serverTimingEnabled(), region: helloRegion(), slowRequestMs: readSlowRequestLogMs() }));

  // Trust forwarded client addresses only through an explicit allowlist.
  const trustedProxyRaw = process.env.TRUSTED_PROXY?.trim();
  if (trustedProxyRaw) {
    const entries = trustedProxyRaw.split(',').map((entry) => entry.trim()).filter(Boolean);
    const valid = entries.length > 0 && entries.every((entry) =>
      ['loopback', 'linklocal', 'uniquelocal'].includes(entry)
      || /^[0-9a-f:.]+(?:\/\d{1,3})?$/i.test(entry),
    );
    if (!valid) throw new Error('TRUSTED_PROXY contains an invalid proxy address or range.');
    app.set('trust proxy', entries);
  }

  // ── Security headers (SEC-09) ──────────────────────────────────
  // Must run before CORS so headers cover OPTIONS preflight and
  // CORS-blocked responses as well as normal routes.
  app.use((_req, res, next) => {
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('X-Frame-Options', 'DENY');
    res.setHeader('Referrer-Policy', 'strict-origin-when-cross-origin');
    res.setHeader('Permissions-Policy', 'camera=(), microphone=(), geolocation=()');
    if (nodeEnv === 'production') {
      res.setHeader(
        'Strict-Transport-Security',
        'max-age=31536000; includeSubDomains',
      );
    }
    next();
  });

  // ── OBS-02: Correlation ID middleware ─────────────────────────────
  // Must run before CORS so X-Correlation-ID is set on every response
  // including preflight, CORS-blocked, and all error paths.
  app.use(correlationMiddleware);

  // ── Configure audit sink ─────────────────────────────────────────
  if (opts.auditSinkOverride) {
    setAuditSink(opts.auditSinkOverride);
  } else {
    // Wire DB-backed audit sink to audit_events table
    setAuditSink(createDbAuditSink(supabase as any));
  }

  // ── Parse and validate allowed origins ─────────────────────────
  // Reject credentials, path, query, hash. Fail closed on empty production set.

  const isProduction = nodeEnv === 'production';
  const entries = webOriginRaw
    .split(',')
    .map((o) => o.trim())
    .filter(Boolean);

  if (entries.length === 0) {
    throw new Error('WEB_ORIGIN is empty — at least one canonical origin is required.');
  }

  const allowedOrigins = new Set<string>();
  for (const entry of entries) {
    const canonical = parseOrigin(entry);
    if (!canonical) {
      throw new Error(
        'WEB_ORIGIN contains a malformed entry. ' +
        'Use canonical http(s)://host:port with no path, query, hash, or credentials.',
      );
    }
    // Production must never allow loopback / unspecified hosts even
    // when explicitly listed — no localhost / 0.0.0.0 in deploy.
    if (isProduction && /^https?:\/\/(localhost|127\.\d+\.\d+\.\d+|\[::1\]|0\.0\.0\.0)(:\d+)?$/.test(canonical)) {
      throw new Error(
        'WEB_ORIGIN contains a loopback entry disallowed in production.',
      );
    }
    // Production must use HTTPS exclusively.
    if (isProduction && canonical.startsWith('http://')) {
      throw new Error('WEB_ORIGIN must use https in production.');
    }
    allowedOrigins.add(canonical);
  }

  // ── CORS (SEC-07) ──────────────────────────────────────────────
  // Production: only exact canonical origins. Non-production: also localhost.

  app.use(
    cors({
      origin(origin, callback) {
        // No Origin header → allow (server-to-server, curl, health checks).
        if (!origin) return callback(null, true);

        // Exact match against canonical allowlist.
        if (allowedOrigins.has(origin)) return callback(null, origin);

        // Non-production: localhost/127.0.0.1 any port.
        if (!isProduction && /^http:\/\/(localhost|127\.0\.0\.1):\d+$/.test(origin)) {
          return callback(null, origin);
        }

        // Disallowed: no ACAO. Browser blocks; API returns 200 (not 500).
        callback(null, false);
      },
    }),
  );

  // ── Public booking link boundary (M035 S06, dark; routes/r1-book.ts) ─
  // After CORS (preflight keeps its behaviour) and BEFORE the global limiter, authentication and
  // every body parser: for exactly its seven method+path pairs it sets no-store, records the
  // request start and, while the public booking flag (with R1 and Meet) is off, answers 503
  // booking_disabled having read nothing. Enabled traffic continues through both IP limiters.
  const r1Book = opts.r1BookDeps
    ? { boundary: createR1BookBoundary(opts.r1BookDeps), router: createR1BookRouter(opts.r1BookDeps) }
    : { boundary: r1BookBoundary, router: r1BookRouter };
  app.use(r1Book.boundary);

  // ── Global rate limiter (after CORS, before auth — SEC-06) ───────
  // RATE_LIMIT_PER_CALLER=true: workers, webhooks, signed-in people and everyone else have separate
  // allowances, and an address is the caller's own (lib/caller-rate-limit.ts). Otherwise one limit by
  // `req.ip` for all.
  const rateWindowSec = boundedInt(process.env.RATE_LIMIT_WINDOW_SEC, 60, 1, 3600);
  const globalIpLimit: RateLimitConfig = {
    limit: boundedInt(process.env.RATE_LIMIT_IP, 300, 1, 100_000),
    windowSec: rateWindowSec,
    maxKeys: 100_000,
  };
  const callerLimit = (raw: string | undefined, fallback: number): RateLimitConfig => ({
    limit: boundedInt(raw, fallback, 1, 100_000), windowSec: rateWindowSec, maxKeys: 100_000,
  });
  const cspReports = createCspReports();
  const requestLimit = perCallerRateLimits()
    ? createCallerRateLimit({
      address: globalIpLimit,
      user: callerLimit(process.env.RATE_LIMIT_USER, 600),
      worker: callerLimit(process.env.RATE_LIMIT_WORKER, 3000),
      webhook: callerLimit(process.env.RATE_LIMIT_WEBHOOK, 3000),
      verify: opts.rateLimitVerify ?? createSupabaseJwtVerifier(env.supabaseUrl),
    })
    : createRateLimitMiddleware({ config: globalIpLimit, prefix: 'global:ip:', useUserKey: false });
  // Browsers send CSP reports by themselves: they have their own allowance, never the visitor's.
  app.use((req, res, next) => (isCspReport(req) ? cspReports.limit : requestLimit)(req, res, next));

  // Internal scoring callback for the Fly voice worker. It is mounted before
  // recruiter auth because it uses a separate constant-time shared-secret
  // boundary and is still covered by the global per-IP limiter.
  app.use('/api/internal/assess', workerAssessRouter);
  app.use('/api/internal/r1/integrity-utterances/v1', express.json({ limit: R1_INTEGRITY_UTTERANCES_BODY_LIMIT }), r1IntegrityUtterancesRouter);
  // Separate worker-only R1 boundary. Its configuration is lazy/never-throwing
  // and it does not share the phone worker-context contract.
  app.use('/api/internal/r1', express.json({ limit: '64kb' }), r1InternalRouter);
  // R1 interview recording (worker -> API: prepare, part-url, object-url, complete). Same worker
  // bearer boundary, mounted right after the R1 internal router. Answers 503 r1_recording_disabled
  // until the R1_RECORDING_S3_* secrets, r1_settings.recording_mode and the candidate's consent are
  // all in place; the config is lazy and never throws, so this mount cannot affect boot.
  app.use('/api/internal/r1/recording', express.json({ limit: '64kb' }), r1RecordingInternalRouter);
  // M044 S02 (dark): the integrity watcher's internal routes (watcher bearer
  // R1_INTEGRITY_SERVICE_SECRET) and the voice worker's intervention report (the worker bearer above).
  // Every path answers 404 having read nothing while R1_MEET_INTEGRITY is off (the default). The
  // largest body is a flag: two flat objects under 4 KB each, so 64kb is generous.
  app.use('/api/internal/r1/integrity/v1', express.json({ limit: '64kb' }), r1IntegrityInternalRouter);
  // Structured Lexy bots (design v3, 3.2): the worker's ledger post. Same worker bearer, same 64 kB
  // limit (the ledger itself is at most 48 kB, m22). Never switch-gated: a pinned round's ledger must land.
  app.use('/api/internal/r1/structured', express.json({ limit: '64kb' }), r1StructuredInternalRouter);

  // Internal phone-worker surface for the named phone voice worker. Mounted
  // beside the scoring callback and for the same reason: it uses the SAME
  // constant-time shared-secret boundary (WORKER_CONTEXT_SECRET), not a
  // recruiter session, and it is still covered by the global per-IP limiter.
  // Disabled by default — both endpoints answer 503 while
  // PHONE_SCREENING_ENABLED is off, having performed no database work.
  //
  // A SCOPED body parser is REQUIRED here, unlike the scoring callback above:
  // that route reads only `req.params`, but every phone-worker route parses a
  // JSON body (`workerEventSchema.safeParse(req.body)` etc.). The global
  // `express.json()` is mounted far below (after recruiter auth), so without
  // this line `req.body` is `undefined` at this router and every worker POST
  // fails schema validation with a flat 400 — which the worker reads as a 4xx
  // `business_error` and, on `classify.human`, hangs up the live call at the
  // consent gate.
  //
  // The limit is DERIVED FROM THE SCHEMA, not guessed (an earlier draft said
  // 64kb because "these payloads are a handful of ids" — false for
  // `/assessment/turn`, whose schema admits 12 turns x 8,000 chars = 96,000
  // chars of transcript text). `express.json`'s limit counts RAW WIRE BYTES:
  // worst schema-valid case is 96,000 chars at up to 6 bytes each once
  // JSON-escaped (`\uXXXX`), ~563 KiB, plus a small envelope. 1mb covers that
  // with headroom and is still half the global 2mb parser. Changing the turn
  // schema's bounds means re-deriving this number — the regression test pins
  // a near-maximum payload so the two cannot drift apart silently.
  // The inbound call server's worker: sleeps, wakes and asks whether a call holds it (M065). Same worker
  // secret, its own small parser, and before the router below so that one never sees these requests.
  app.use('/api/internal/phone/inbound-server', express.json({ limit: '4kb' }), phoneInboundServerRouter);
  app.use('/api/internal/phone', express.json({ limit: '1mb' }), phoneWorkerRouter);

  // Internal readiness surface for the on-demand voice worker (PR B / cost &
  // scale plan §2). ONE endpoint — POST /ready — which the worker calls on
  // LiveKit registration so the orchestrator can flip its lease to `ready`
  // before admitting a caller/candidate. Same constant-time WORKER_CONTEXT_SECRET
  // boundary as the phone-worker surface, not a recruiter session, and mounted
  // before recruiter auth for the same reason. A scoped JSON parser is required
  // here too: the global express.json() is mounted far below (after recruiter
  // auth), so without this the readiness body is undefined at this router. The
  // limit is small — four short ids — so 16kb is generous. Disabled by default:
  // the route 404s while WORKER_ORCHESTRATION is off, having performed no
  // database work.
  app.use('/api/internal/voice-worker', express.json({ limit: '16kb' }), voiceWorkerRouter);

  // Inbound Ashby webhook receiver. Mounted before recruiter auth because its
  // trust boundary is the HMAC-SHA256 Ashby-Signature verified over the raw
  // request bytes (not a recruiter session). It reads the raw body itself and
  // is still covered by the global per-IP limiter. Disabled by default: it
  // fails closed (503) unless ASHBY_INTEGRATION_ENABLED + a secret are set.
  app.use('/api/integrations/ashby', ashbyWebhookRouter);

  // Inbound LiveKit PHONE webhook receiver. Mounted before recruiter auth for
  // the same reason as the Ashby receiver: its trust boundary is the
  // LiveKit-signed `Authorize` JWT verified over the exact raw request bytes,
  // not a recruiter session. Only `POST /webhook` exists on the router, so any
  // other method or path under this prefix falls through to the auth
  // middleware below and is rejected — the public surface is one exact
  // method-and-path pair, not the prefix. Still covered by the global per-IP
  // limiter. Disabled by default: it fails closed (503) unless
  // PHONE_SCREENING_ENABLED is on AND the existing LiveKit key pair is set.
  app.use('/api/integrations/livekit-phone', phoneWebhookRouter);

  // Inbound Plivo answer-first ("bounce") callbacks. Mounted before recruiter
  // auth for the same reason as the other webhooks: its trust boundary is the
  // Plivo V3 signature over the request, not a recruiter session. Only the
  // three POST callbacks exist on the router, so any other method/path under
  // this prefix falls through to the auth middleware and is rejected. Still
  // covered by the global per-IP limiter. Disabled by default: fails closed
  // (503) unless PHONE_BOUNCE_MODE is on AND a Plivo auth token is set. The
  // router carries its OWN scoped urlencoded parser (Plivo posts form-encoded
  // params, and the global JSON parser is mounted far below, after auth).
  app.use('/api/integrations/plivo', plivoWebhookRouter);

  // Inbound Plivo call-back line (M064): a person rings one of our caller
  // numbers back and hears a recorded message (press 1 = call me back, 9 =
  // stop calls). Mounted before recruiter auth for the same reason as the
  // other webhooks: Plivo sends no session; its trust boundary is the secret
  // key in the path (compared in constant time over sha256 digests) plus, once
  // a Plivo auth token is set, the Plivo V3 signature over the request. Only
  // the three POST callbacks exist on the router, and its own catch-all
  // answers every other method/path under this prefix with an empty 404, so
  // nothing here reaches the auth middleware below. Still covered by the
  // global per-IP limiter. Disabled by default: fails closed (503, no
  // database work) unless PLIVO_CALLBACK_ENABLED is on AND a valid key and
  // base URL are set. The router carries its OWN scoped urlencoded parser.
  app.use('/api/integrations/plivo-callback', plivoCallbackRouter);

  // Inbound Recall.ai webhooks for R1 over Google Meet (M034 S03). Mounted
  // before recruiter auth for the same reason as the other webhooks: its trust
  // boundary is the Svix workspace signature verified over the exact raw
  // request bytes, not a recruiter session. Only the two POSTs exist on the
  // router (/webhook for bot status, /realtime for participant events), so any
  // other method/path under this prefix falls through to the auth middleware
  // and is rejected. Still covered by the global per-IP limiter. Inert until
  // R1_MEET_ENABLED and R1 are both on: it answers 200 `disabled` with no body
  // read, verification, database or queue work (a 503 would get the Recall
  // endpoint disabled before go-live). It reads its own raw body.
  app.use('/api/integrations/recall', recallWebhookRouter);

  // Meta's WhatsApp webhook (M050). Mounted before recruiter auth like the receivers above: its trust
  // boundary is Meta's X-Hub-Signature-256 HMAC over the exact raw bytes. Only GET and POST /webhook
  // exist on the router. Dark (app secret or verify token unset): POST answers 200 `disabled` with no
  // body read and no database work; GET answers 404. It reads its own raw body.
  app.use('/api/integrations/whatsapp', whatsappWebhookRouter);

  // Ashby partner (marketplace Assessments) API, M042 part A. Mounted before
  // recruiter auth like the receivers above: its trust boundary is the partner
  // API key Ashby sends as Basic auth, resolved to one customer connection
  // (integrations/ashby-partner/auth.ts), not a staff session. Still covered by
  // the global per-IP limiter. DARK: unless ASHBY_PARTNER_ENABLED=true every
  // method and path under this prefix answers an empty 404 having read no body
  // and made no database call. The router carries its own 32 kB JSON parser,
  // run after its dark gate and its key check, and answers every path under the
  // prefix itself, so nothing here reaches the auth middleware below.
  app.use('/api/integrations/ashby-partner', ashbyPartnerRouter);

  // ── Auth middleware: runs after CORS so preflight succeeds ─────
  // Uses DI seam when authDeps is provided (tests).
  setAuthSupabaseClient(supabase as any);
  // M039 revision 2: ONLY this global middleware may turn an allowlist denial into a read-only shared
  // viewer (lib/shared-viewer.ts); the gate right below then allows it the exact reads of the two
  // shared pages and nothing else.
  const injected = opts.authDeps;
  const legacySeam = !!injected?.getUser && !injected?.resolveAccess;
  const resolveShared: SharedAccessResolver | undefined = injected?.resolveShared
    ?? (injected?.getUser || injected?.resolveAccess || injected?.resolveMembership
      ? undefined
      : createDefaultSharedAccessResolver());
  // M045 S7 (2B): AUTH_VERIFY_MODE=local (default remote) verifies the token locally and checks access
  // read-only (cached for AUTH_CACHE_TTL_MS, default 0 = off); every doubt runs today's path. Only
  // the live app (no injected test deps) reads the switch; tests inject `authLocal`.
  const sharedCheck = !legacySeam && resolveShared ? createSharedPrincipalCheck(resolveShared) : undefined;
  let local: LocalAuthPath | undefined = opts.authLocal;
  if (!local && !injected && readAuthVerifyMode() === 'local') {
    const cacheTtlMs = readAuthCacheTtlMs();
    local = createLiveLocalAuthPath(env.supabaseUrl, cacheTtlMs) ?? undefined;
    // One line at start-up, fixed words and one number: the read-only check after switching.
    if (local) console.info(`[auth] sign-in check: local verification on, cache ${cacheTtlMs} ms`);
    else console.warn('[auth] AUTH_VERIFY_MODE=local ignored: SUPABASE_URL is not a plain https origin; the remote check stays on');
  }
  const requireAuth = createRequireAuth(opts.authDeps, local ? { sharedCheck, local } : { sharedCheck });

  app.use((req, res, next) => {
    if (isPublicRoute(req.method, req.path)) {
      next();
      return;
    }
    markAuthStart(req);
    requireAuth(req, res, () => {
      markAuthEnd(req);
      next();
    });
  });

  // ── Ask Hiku's one-use ticket (M056): used up and taken off the request before anything else sees it ─
  app.use(hikuTicketGate);

  // ── Shared viewer choke point (M039): default deny, right after auth ─
  // A shared principal may make only the exact GET reads in SHARED_VIEWER_ROUTES; everything else is
  // the uniform 403 before any router runs. Staff requests pass untouched.
  app.use(sharedViewerGate);

  // ── Viewer read-only guard: applies to all non-public routes ───
  app.use((req, res, next) => {
    if (isPublicRoute(req.method, req.path)) {
      next();
      return;
    }
    viewerReadOnly(req, res, next);
  });

  // ── Rate limit middleware: per-user for authenticated requests ─
  const defaultRateLimit: RateLimitConfig = {
    limit: boundedInt(process.env.RATE_LIMIT_DEFAULT, 100, 1, 100_000),
    windowSec: rateWindowSec,
    maxKeys: 100_000,
  };
  const strictRateLimit: RateLimitConfig = {
    limit: boundedInt(process.env.RATE_LIMIT_STRICT, 20, 1, 100_000),
    windowSec: rateWindowSec,
    maxKeys: 100_000,
  };

  app.use('/api/roles', createRateLimitMiddleware({ config: defaultRateLimit, prefix: 'roles:', useUserKey: true }));
  // ASK HIKU STARTS GET THEIR OWN, MUCH TIGHTER BUCKET.
  //
  // Every other model-invoking route here is strict — screening, assess,
  // resumes — and this was the one that was not, while being the most
  // expensive of them: one press detaches up to SIX DeepSeek v4-pro calls
  // (3 attempts x the runner's own retry) each with a 240s floor.
  //
  // The per-owner row constraint does not bound this. `cancelRoleDraft` frees
  // the slot the instant it writes `status='cancelled'`, but `shouldCancel`
  // is only read BETWEEN attempts, so the call already in flight runs to
  // completion and keeps billing — start, cancel, start holds generations
  // open, and the shared `/api/roles` bucket allowed ~100 of those a minute.
  // That matters beyond the bill: the DeepSeek runner is a module-level
  // singleton whose circuit breaker is shared with resume parsing and v2
  // scorecard scoring, in the process that also serves the phone worker. A
  // draft storm drawing provider 429s opens that breaker for all three.
  //
  // MOUNTED ON THE POST, not with `app.use('/api/roles/draft', …)`. `app.use`
  // is method-agnostic and prefix-matching, so that form would also throttle
  // `GET /draft` and `GET /draft/:id` — and the client polls those every 2s
  // (0.5 req/s) against a bucket that refills at a third of that. The
  // limiter would then break the progress display it is protecting.
  const roleDraftStartRateLimit: RateLimitConfig = {
    limit: boundedInt(process.env.RATE_LIMIT_ROLE_DRAFT, 5, 1, 100_000),
    windowSec: rateWindowSec,
    maxKeys: 100_000,
  };
  app.post('/api/roles/draft', createRateLimitMiddleware({
    config: roleDraftStartRateLimit, prefix: 'role-draft-start:', useUserKey: true,
  }));
  // REPHRASE IS ALSO MODEL-INVOKING, but one short generation rather than six
  // long ones, so it takes the STRICT bucket the other provider-backed routes
  // use rather than a third one of its own. 20/window is roughly one press per
  // question on a long template, which is the realistic ceiling for a button
  // that sits beside a field. Mounted on the POST for the same reason the
  // draft limiter is: `app.use` would catch nothing else here today, but the
  // next `/api/roles/questions/...` read added beneath it would inherit a
  // bucket sized for generations.
  app.post('/api/roles/questions/rephrase', createRateLimitMiddleware({
    config: strictRateLimit, prefix: 'role-rephrase:', useUserKey: true,
  }));
  // "Shorten with Ask Hiku" on the job description: model-invoking like Rephrase,
  // so the same strict bucket under its own prefix, mounted on the POST only.
  app.post('/api/roles/jd/shorten', createRateLimitMiddleware({
    config: strictRateLimit, prefix: 'role-jd-shorten:', useUserKey: true,
  }));
  // M057 Bot knowledge: the default bucket for the area; Try it calls the model, so the strict bucket on its
  // POST only (20 per window per user), under its own prefix. The editor's live check (POST /check, a regex
  // run, no database) fires on pauses while typing: its own roomier bucket, and it does not spend the area's,
  // so typing never blocks saving (review web minor 15).
  const botKnowledgeArea = createRateLimitMiddleware({ config: defaultRateLimit, prefix: 'bot-knowledge:', useUserKey: true });
  app.use('/api/bot-knowledge', (req, res, next) => {
    if (req.method === 'POST' && req.path === '/check') {
      next();
      return;
    }
    botKnowledgeArea(req, res, next);
  });
  app.post('/api/bot-knowledge/check', createRateLimitMiddleware({
    config: { ...defaultRateLimit, limit: Math.max(defaultRateLimit.limit, 300) },
    prefix: 'bot-knowledge-check:', useUserKey: true,
  }));
  app.post('/api/bot-knowledge/try', createRateLimitMiddleware({
    config: strictRateLimit, prefix: 'bot-knowledge-try:', useUserKey: true,
  }));
  // M067 Sources: a link, a file and Read again share one small hourly bucket per person (each is a fetch or an
  // upload, a scan and a parse), after the area's own. Only a reading that was accepted counts (S37): a wrong
  // address or a full queue costs nothing. Reads and presses take the area's bucket only.
  const sourceReads = createRateLimitMiddleware({
    config: { limit: SOURCE_READS_PER_HOUR, windowSec: 3_600, maxKeys: 100_000 }, prefix: 'bot-knowledge-source-read:', useUserKey: true, countsOnly: 202,
  });
  app.post('/api/bot-knowledge/sources/link', sourceReads);
  app.post('/api/bot-knowledge/sources/file', sourceReads);
  app.post('/api/bot-knowledge/sources/:id/read', sourceReads);
  app.use('/api/candidates', createRateLimitMiddleware({ config: defaultRateLimit, prefix: 'candidates:', useUserKey: true }));
  app.use('/api/interview-rounds', createRateLimitMiddleware({ config: defaultRateLimit, prefix: 'r1-rounds:', useUserKey: true }));
  // R1 candidate routes (link-token authenticated): their own per-IP bucket for
  // every route, plus a tighter one, shared by the two routes that create a room
  // or an attempt. The tight one is keyed on the LINK (its body token), not the
  // IP: behind a proxy that hides the client address every candidate would share
  // one IP bucket, and unauthenticated junk could lock them all out of
  // preflight and admission. It is mounted on those POSTs only, so the polled
  // status and the 202 exchange loop never spend it, and it reads the (tiny)
  // body itself because the global JSON parser is mounted further down.
  const r1StartBody = express.json({ limit: '4kb' });
  app.use('/api/r1', createR1RateLimit(rateWindowSec));
  app.post('/api/r1/preflight', r1StartBody, createR1StartRateLimit(rateWindowSec));
  app.post('/api/r1/attempts', r1StartBody, createR1StartRateLimit(rateWindowSec));
  // The Meet bridge exchange (M034, dark) gets its own tight bucket, keyed on the
  // bridge ticket its body names (a digest), else the IP: it neither spends nor is
  // spent by the link-keyed start bucket. The per-IP bucket above covers it too.
  app.post('/api/r1/meet/exchange', r1StartBody, createR1MeetExchangeRateLimit(rateWindowSec));
  // The bridge page's tile health report: a tiny body (2 kb cap) and its own per-ticket bucket, so
  // it never spends the exchange's. The per-IP bucket above covers it too.
  app.post('/api/r1/meet/tile-report', express.json({ limit: '2kb' }), createR1MeetTileReportRateLimit(rateWindowSec));
  app.use('/api/screening', createRateLimitMiddleware({ config: strictRateLimit, prefix: 'screening:', useUserKey: true }));
  app.use('/api/assess', createRateLimitMiddleware({ config: strictRateLimit, prefix: 'assess:', useUserKey: true }));
  app.use('/api/resumes', createRateLimitMiddleware({ config: strictRateLimit, prefix: 'resumes:', useUserKey: true }));
  const livekitLimit = createRateLimitMiddleware({ config: strictRateLimit, prefix: 'livekit:', useUserKey: true });
  // The workers' own route here (worker-context) already spent the workers' allowance.
  app.use('/api/livekit', (req, res, next) => (isWorkerRequest(res) ? next() : livekitLimit(req, res, next)));
  // The two retired browser-interview session routes need no login, so their 410 is answered here,
  // ahead of the shared JSON parser below. The router carries the same guard for every other mount.
  app.use(retiredSessionRoutesGuard);
  // Recordings: the download/revoke paths keep the STRICT bucket, but the
  // 0038 operator health surface must not sit behind it. An ops poller on a
  // tight interval would exhaust 20 requests/window, and a throttled read is
  // indistinguishable from `backlog_unavailable` → `degraded` — i.e. the
  // limiter would manufacture the exact false alarm the surface exists to
  // avoid. `/health` gets the default bucket with its own prefix (so it also
  // cannot consume the download bucket); an over-limit caller gets a plain
  // 429, which the client contract must NOT read as degraded.
  const recordingsStrictLimiter = createRateLimitMiddleware({
    config: strictRateLimit, prefix: 'recordings:', useUserKey: true,
  });
  const recordingsHealthLimiter = createRateLimitMiddleware({
    config: defaultRateLimit, prefix: 'recordings-health:', useUserKey: true,
  });
  app.use('/api/recordings', (req, res, next) => (
    req.path === '/health'
      ? recordingsHealthLimiter(req, res, next)
      : recordingsStrictLimiter(req, res, next)
  ));
  app.use('/api/dsar', createRateLimitMiddleware({ config: defaultRateLimit, prefix: 'dsar:', useUserKey: true }));
  // GOV-08/09/10: consent routes are recruiter/authenticated-only (fail-closed).
  // Candidate consent-before-join is a synthetic client-side mechanism (see
  // CandidateJoinPage) — these API routes carry no per-candidate grant and are
  // deliberately NOT added to the public allowlist. Legal D-010 remains an
  // unwaived go-live gate.
  app.use('/api/consent', createRateLimitMiddleware({ config: defaultRateLimit, prefix: 'consent:', useUserKey: true }));
  // Phase 9 L2/L3/L4: mount rate limits for the new routers. Public
  // candidate-facing paths (candidate-consent, appeals) get the strict
  // per-IP/per-user bucket; recruiter/admin paths use the default bucket.
  app.use('/api/admin', createRateLimitMiddleware({ config: defaultRateLimit, prefix: 'admin:', useUserKey: true }));
  app.use('/api/me', createRateLimitMiddleware({ config: defaultRateLimit, prefix: 'me:', useUserKey: true }));
  app.use('/api/status', createRateLimitMiddleware({ config: defaultRateLimit, prefix: 'status:', useUserKey: true }));
  app.use('/api/notes', createRateLimitMiddleware({ config: defaultRateLimit, prefix: 'notes:', useUserKey: true }));
  app.use('/api/review-marks', createRateLimitMiddleware({ config: defaultRateLimit, prefix: 'review-marks:', useUserKey: true }));
  app.use('/api/scorecards', createRateLimitMiddleware({ config: defaultRateLimit, prefix: 'scorecards:', useUserKey: true }));
  // Structured Lexy bots (design v3, 3.2): the default bucket for the builder, and the STRICT bucket under
  // its own prefix for the two model-invoking routes (question and levels), mounted on the POSTs only and
  // AFTER the default one, so their X-RateLimit-* headers describe the tighter bucket (the Rephrase rule).
  app.use('/api/r1-bots', createRateLimitMiddleware({ config: defaultRateLimit, prefix: 'r1-bots:', useUserKey: true }));
  const r1BotGenerateLimiter = createRateLimitMiddleware({ config: strictRateLimit, prefix: 'r1-bot-generate:', useUserKey: true });
  app.post('/api/r1-bots/:id/generate/question', r1BotGenerateLimiter);
  app.post('/api/r1-bots/:id/generate/levels', r1BotGenerateLimiter);
  // ASK HIKU ON THE METRIC FORM is model-invoking like Rephrase — one short
  // generation, retried once — so it takes the same STRICT bucket under its
  // own prefix, mounted on the POST for Rephrase's reason: `app.use` would
  // also catch every library read and edit beneath `/api/scorecards/metrics`.
  // AFTER the default bucket above, as Rephrase is after `/api/roles`'s: both
  // apply, and the one registered last writes the `X-RateLimit-*` headers the
  // client sees, which must describe the tighter one.
  app.post('/api/scorecards/metrics/draft', createRateLimitMiddleware({
    config: strictRateLimit, prefix: 'scorecard-metric-draft:', useUserKey: true,
  }));
  app.use('/api/candidate-consent', createRateLimitMiddleware({ config: strictRateLimit, prefix: 'candidate-consent:', useUserKey: true }));
  app.use('/api/notifications', createRateLimitMiddleware({ config: defaultRateLimit, prefix: 'notifications:', useUserKey: true }));
  // M045 S10: the Dashboard's numbers in one read (404 unless CANDIDATE_LIST_MODE=server).
  app.use('/api/dashboard', createRateLimitMiddleware({ config: defaultRateLimit, prefix: 'dashboard:', useUserKey: true }));
  // Candidate buckets (0225): reads and writes on the default bucket; the chat POST adds the strict one under its
  // own prefix (registered after the default, so the headers the client sees describe the tighter one).
  app.use('/api/buckets', createRateLimitMiddleware({ config: defaultRateLimit, prefix: 'buckets:', useUserKey: true }));
  app.use('/api/bucket-notifications', createRateLimitMiddleware({ config: defaultRateLimit, prefix: 'bucket-notifications:', useUserKey: true }));
  // M059 TA-pending assistant: the default bucket for the area (the run poll is a memory read); starting a run calls
  // the model many times, so its POST also has the strict bucket under its own prefix.
  app.use('/api/ta-pending-agent', createRateLimitMiddleware({ config: defaultRateLimit, prefix: 'ta-pending-agent:', useUserKey: true }));
  app.post('/api/ta-pending-agent/runs', createRateLimitMiddleware({
    config: strictRateLimit, prefix: 'ta-pending-agent-runs:', useUserKey: true,
  }));
  app.post('/api/buckets/:id/candidates/:candidateId/messages', createRateLimitMiddleware({
    config: strictRateLimit, prefix: 'bucket-messages:', useUserKey: true,
  }));
  app.use('/api/export', createRateLimitMiddleware({ config: defaultRateLimit, prefix: 'export:', useUserKey: true }));
  app.use('/api/appeals', createRateLimitMiddleware({ config: strictRateLimit, prefix: 'appeals:', useUserKey: true }));
  // Ashby Mission Control (recruiter/admin-authenticated; distinct from the
  // pre-auth webhook path). Reads are interviewer+, actions admin-only.
  app.use('/api/integrations/ashby/mission-control', createRateLimitMiddleware({ config: defaultRateLimit, prefix: 'ashby-mc:', useUserKey: true }));
  app.use('/api/integrations/ashby/review', createRateLimitMiddleware({ config: defaultRateLimit, prefix: 'ashby-review:', useUserKey: true }));
  // Internal phone screening calendar/engagement/health/control surface
  // (recruiter-authenticated; reads interviewer+, mutations admin-only). The
  // DEFAULT bucket, deliberately: `/api/phone/health` is an operator poll, and
  // the strict bucket's 20-per-window would throttle it into looking degraded —
  // manufacturing the exact false alarm the surface exists to avoid (the
  // recordings-health precedent above). A throttled caller gets a plain 429,
  // which the client contract must NOT read as degraded.
  app.use('/api/phone', createRateLimitMiddleware({ config: defaultRateLimit, prefix: 'phone:', useUserKey: true }));
  // Business impact (M031): interviewer+ aggregates and the candidate list behind them,
  // admin switches. Each is one database function call; the default bucket.
  app.use('/api/impact', createRateLimitMiddleware({ config: defaultRateLimit, prefix: 'impact:', useUserKey: true }));
  // M052 WhatsApp page (Christy and Lexy): reads viewer+, invites interviewer+, switches admin.
  app.use('/api/whatsapp', createRateLimitMiddleware({ config: defaultRateLimit, prefix: 'whatsapp:', useUserKey: true }));
  // Ask Hiku (M047, dark; design 3.5 / 3.6): ONLY when the runtime exists. Every route but the
  // events long-poll takes the default bucket under its own prefix; the poll is exempt from those
  // buckets but has its own (below), and its held polls are capped per machine and per user inside
  // the router (HIKU_POLL_MAX_HELD, HIKU_POLL_MAX_HELD_PER_USER).
  // Sending a message also takes its own bucket of 10 per window, mounted on the POST like the role
  // draft limiter and AFTER the default one, so its X-RateLimit-* headers describe the tighter one.
  const hiku = opts.hiku ?? null;
  if (hiku) {
    const hikuDefaultLimiter = createRateLimitMiddleware({ config: defaultRateLimit, prefix: 'hiku:', useUserKey: true });
    app.use('/api/hiku', (req, res, next) => (
      req.method === 'GET' && /^\/conversations\/[^/]+\/events\/?$/.test(req.path)
        ? next()
        : hikuDefaultLimiter(req, res, next)
    ));
    app.post('/api/hiku/conversations/:id/messages', createRateLimitMiddleware({
      config: { limit: 10, windowSec: rateWindowSec, maxKeys: 100_000 }, prefix: 'hiku-msg:', useUserKey: true,
    }));
    // The long-poll has its own generous bucket (120 per window per user) so a looping client is
    // bounded without touching any other Hiku or page bucket.
    app.get('/api/hiku/conversations/:id/events', createRateLimitMiddleware({
      config: { limit: 120, windowSec: rateWindowSec, maxKeys: 100_000 }, prefix: 'hiku-events:', useUserKey: true,
    }));
    // S4: a confirmation click (confirm or decline) takes one strict per-user bucket of 10 per window
    // (shared by both, AFTER the default one, like the message bucket); clearing the automatic halt
    // takes the admin convention (the default bucket under its own admin prefix).
    const hikuActionLimiter = createRateLimitMiddleware({
      config: { limit: 10, windowSec: rateWindowSec, maxKeys: 100_000 }, prefix: 'hiku-action:', useUserKey: true,
    });
    app.post('/api/hiku/actions/:id/confirm', hikuActionLimiter);
    app.post('/api/hiku/actions/:id/decline', hikuActionLimiter);
    app.post('/api/hiku/admin/clear-halt', createRateLimitMiddleware({ config: defaultRateLimit, prefix: 'hiku-admin:', useUserKey: true }));
    // S6 (design 3.5 / 3.7): a JD upload takes its own strict per-user bucket of 5 per hour, AFTER the
    // default one like the message bucket, so its X-RateLimit-* headers describe the tighter one.
    app.post('/api/hiku/conversations/:id/attachments', createRateLimitMiddleware({
      config: { limit: 5, windowSec: 3_600, maxKeys: 100_000 }, prefix: 'hiku-upload:', useUserKey: true,
    }));
    // M047 pasted pictures: an upload takes its own per-user bucket (60 an hour: four pictures a message, a dozen
    // messages), a picture read another (a chat page reads each of its pictures once), AFTER the default one.
    app.post('/api/hiku/conversations/:id/pictures', createRateLimitMiddleware({
      config: { limit: 60, windowSec: 3_600, maxKeys: 100_000 }, prefix: 'hiku-picture-up:', useUserKey: true,
    }));
    app.get('/api/hiku/conversations/:id/pictures/:pictureId', createRateLimitMiddleware({
      config: { limit: 300, windowSec: rateWindowSec, maxKeys: 100_000 }, prefix: 'hiku-picture:', useUserKey: true,
    }));
    // S7: a report read or export takes its own modest per-user bucket of 30 per window, and the
    // digest and its opt-in one of 10, AFTER the default one like the message bucket.
    app.use('/api/hiku/reports', createRateLimitMiddleware({
      config: { limit: 30, windowSec: rateWindowSec, maxKeys: 100_000 }, prefix: 'hiku-report:', useUserKey: true,
    }));
    // Documents (0242): reading a page takes its own modest per-user bucket of 30 per window, AFTER the default one.
    app.use('/api/hiku/documents', createRateLimitMiddleware({
      config: { limit: 30, windowSec: rateWindowSec, maxKeys: 100_000 }, prefix: 'hiku-document:', useUserKey: true,
    }));
    const hikuDigestLimiter = createRateLimitMiddleware({
      config: { limit: 10, windowSec: rateWindowSec, maxKeys: 100_000 }, prefix: 'hiku-digest:', useUserKey: true,
    });
    app.post('/api/hiku/conversations/:id/digest', hikuDigestLimiter);
    app.put('/api/hiku/conversations/:id/digest-opt-in', hikuDigestLimiter);
    // M047 reads (R69): the database query and the Ashby reads take their own per-user bucket of 20 per
    // window, AFTER the default one like the message bucket (each tool also has its own daily budget).
    app.use('/api/hiku/reads', createRateLimitMiddleware({
      config: { limit: 20, windowSec: rateWindowSec, maxKeys: 100_000 }, prefix: 'hiku-reads:', useUserKey: true,
    }));
    // M047 slice M: the attention list, the memory and "My Hiku agents" share a per-user bucket of 60 per
    // window, AFTER the default one (the attention list itself is built at most once a minute per user).
    const hikuMineLimiter = createRateLimitMiddleware({
      config: { limit: 60, windowSec: rateWindowSec, maxKeys: 100_000 }, prefix: 'hiku-mine:', useUserKey: true,
    });
    app.use(['/api/hiku/mine', '/api/hiku/attention', '/api/hiku/memories', '/api/hiku/my-agents'], hikuMineLimiter);
    app.use('/api/hiku/conversations/:id/agent', hikuMineLimiter);
    // Reply feedback (thumbs up / down): pressing a thumb is one small write; the admin read is rarer.
    const hikuFeedbackLimiter = createRateLimitMiddleware({
      config: { limit: 60, windowSec: rateWindowSec, maxKeys: 100_000 }, prefix: 'hiku-feedback:', useUserKey: true,
    });
    app.put('/api/hiku/conversations/:id/messages/:messageId/rating', hikuFeedbackLimiter);
    app.delete('/api/hiku/conversations/:id/messages/:messageId/rating', hikuFeedbackLimiter);
    app.use('/api/hiku/feedback', hikuFeedbackLimiter);
    // R71: the Ashby writes (each after Confirm; 20 a day per account) take their own small bucket.
    app.use('/api/hiku/writes', createRateLimitMiddleware({
      config: { limit: 20, windowSec: rateWindowSec, maxKeys: 100_000 }, prefix: 'hiku-writes:', useUserKey: true,
    }));
  }

  // Public: health endpoint (no auth). Bounded — `{ ok: true }` only, so
  // no model/provider/internal dependency leaks to unauthenticated callers.
  app.get('/api/health', (_req, res) => res.json({ ok: true }));

  // CSP violation report endpoint: 64 KiB bound, runs before the
  // main JSON parser so oversized CSP reports are rejected at 64 KiB.
  app.use(
    '/api/csp-report',
    express.json({
      limit: '64kb',
      type: ['application/json', 'application/csp-report', 'application/reports+json'],
    }),
    cspReports.router,
  );

  // The public booking link's own 4 KB JSON parser (its seven operations only), ahead of the global
  // one, which then skips the request. A parser failure answers 400 invalid_request.
  app.use(r1BookBodyParser);

  app.use(express.json({ limit: '2mb' }));
  // M045 S7 (2A), defensive: keeps every handler below in the request's async context so their
  // database time counts in `db` even if a parser ever lost it (a reference compare today).
  app.use(serverTimingReenter);

  app.use('/api/roles', rolesRouter);
  app.use('/api/resumes', resumesRouter);
  app.use('/api/candidates', candidatesRouter);
  app.use('/api', r1Router);
  // R1 recording, staff side (R1-REC): the playback mint under /api/interview-rounds (so it shares
  // that default rate bucket) and the admin health read. GET only, so viewers pass viewerReadOnly.
  app.use('/api', r1RecordingStaffRouter);
  // M044 S03 (dark): the integrity observations of a round, staff only (never on the shared-viewer
  // allow-list), under /api/interview-rounds; with R1_MEET_INTEGRITY off nothing of integrity is read.
  app.use('/api', r1IntegrityStaffRouter);
  // Read-only HR read models (availability, usage); see routes/r1-hr.ts.
  app.use('/api', r1HrRouter);
  // R1 over Google Meet (M034, dark): the HR read of the Meet bookings, viewer+, under
  // /api/interview-rounds (that prefix's per-user bucket). Reads nothing while Meet is off.
  app.use('/api', r1MeetBookingsRouter);
  // R1 candidate surface (exact public allowlist entries in lib/auth.ts). Each
  // route authenticates with the link token, or the attempt token + nonce.
  app.use('/api/r1', r1CandidateRouter);
  // Lexy's public booking link (M035 S06, dark): exact public allowlist entries in lib/auth.ts, gated
  // by the boundary above and again inside the router.
  app.use('/api/r1', r1Book.router);
  // Read-only Ashby workflow card for a candidate. A separate router so the
  // Ashby integration stays out of the core candidates route; `/:id` above
  // never matches `/:id/ashby-workflow`, so ordering is not load-bearing.
  app.use('/api/candidates', ashbyCandidateWorkflowRouter);
  // The candidate page's short TA feedback section (0206, dark behind CALIBRATION_PAGE): interviewer+,
  // the candidate page's scope; never on the shared-viewer list. `/:id` above never matches it.
  app.use('/api/candidates', calibrationCandidateRouter);
  app.use('/api/screening', screeningRouter);
  app.use('/api/livekit', invitesRouter);
  app.use('/api/livekit', livekitRouter);
  app.use('/api/recordings', recordingsRouter);
  app.use('/api/dsar', dsarRouter);
  app.use('/api', consentRouter);
  app.use('/api/assess', assessRouter);

  // Phase 9 L4 wiring: admin/status/me + L3 domain routers. Mounted after the
  // global auth + viewer-read-only + rate-limit middleware; each router keeps
  // its own per-route role guards (admin/me enforce at the router boundary).
  app.use('/api/admin', adminRouter);
  // Recruiter-facing funnel KPIs. Same aggregation as the admin route, gated
  // at interviewer+ inside the router; the admin boundary stays absolute.
  app.use('/api/funnel', funnelRouter);
  // Business impact (M031 S5): the read model in 0140. Each route states its own gate
  // (interviewer+ for the page, admin for the per-mapping switch) inside the router.
  app.use('/api/impact', impactRouter);
  // Candidate buckets (0225): own buckets, sharing by colleague email, the chat and the bell. The database
  // decides access from the login's confirmed email; a shared viewer reaches only six exact entries.
  app.use('/api/buckets', bucketsRouter);
  // M059 TA-pending assistant (404 unless TA_PENDING_AGENT_ENABLED=on): staff only, runs in memory, buckets on the
  // user's own account through the bucket functions.
  app.use('/api/ta-pending-agent', taPendingAgentRouter);
  app.use('/api/bucket-notifications', bucketNotificationsRouter);
  // Calibration (0206, dark behind CALIBRATION_PAGE): the bot's verdict next to the TA's decision, with the
  // TA's reasons. Interviewer+ (interviewers their own candidates), never a shared viewer.
  app.use('/api/calibration', calibrationRouter);
  app.use('/api/status', statusRouter);
  app.use('/api/me', meRouter);
  app.use('/api/notes', notesRouter);
  // Reviewed / Not reviewed (0171): one mark per phone screening or R1 round, shared by the team.
  app.use('/api/review-marks', reviewMarksRouter);
  // Scorecard domain: global metric library ("Scorebar") + per-role scorecards.
  // Reads are viewer/interviewer+, library mutations admin-only, role scorecard
  // mutations interviewer-owns-own / admin-all (each guarded inside the router).
  app.use('/api/scorecards', scorecardsRouter);
  // Structured Lexy bots, the builder (design v3, 3.2; dark: 404 `not_enabled` unless
  // R1_STRUCTURED_BUILDER=on). Roles and ownership mirror Christy's agents inside the router.
  app.use('/api/r1-bots', r1BotsRouter);
  app.use('/api/candidate-consent', candidateConsentRouter);
  app.use('/api/notifications', notificationsRouter);
  app.use('/api/dashboard', dashboardRouter);
  app.use('/api/export', exportRouter);
  app.use('/api/appeals', appealsRouter);
  app.use('/api/integrations/ashby/mission-control', ashbyMissionControlRouter);
  // The TA feedback worker's counts (0205), admin only, audited; not on /health (its timing budget).
  app.use('/api/integrations/ashby/mission-control', taFeedbackStatusRouter);
  app.use('/api/integrations/ashby/review', ashbyReviewRouter);
  // Phone screening operator API. Disabled by default: while
  // PHONE_SCREENING_ENABLED is off, its reads answer `enabled: false` without
  // touching the database and its mutations are refused with 503.
  app.use('/api/phone', phoneApiRouter);
  // M052 WhatsApp page (dark by default: every switch off; F9 empty reads before 0222 is applied).
  app.use('/api/whatsapp', whatsappStaffRouter);
  // M054 TA replies to WhatsApp chats (dark: staff_reply_on is false; F9 404 / off before 0231 applies).
  app.use('/api/whatsapp', whatsappStaffReplyRouter);
  // M067 Sources (dark: 503 not_armed unless WHATSAPP_SOURCES_ENABLED=true; admins only). BEFORE Bot knowledge, whose
  // own gate lets interviewers in while ta_access is on.
  app.use('/api/bot-knowledge/sources', whatsappSourcesRouter);
  // M057 Bot knowledge (on by default; admin only until ta_access; WHATSAPP_KNOWLEDGE_ENABLED=false answers armed false / 503 not_armed).
  app.use('/api/bot-knowledge', whatsappKnowledgeRouter);
  // Ask Hiku (M047, dark): mounted only with the runtime; the router checks role, pilot list and
  // chat ownership itself. `/api/me` reads app.locals.hikuVisibleFor for its hiku flag.
  if (hiku) {
    app.locals.hikuVisibleFor = hiku.visibleFor;
    app.use('/api/hiku', createHikuRouter(hiku));
    // S4: confirm / decline a live action and clear the halt; the same visibility gate inside.
    app.use('/api/hiku', createHikuActionsRouter(hiku));
    // S6: the JD upload; the same visibility gate inside.
    app.use('/api/hiku', createHikuAttachmentsRouter(hiku));
    // M047: pasted pictures (upload and read); the same visibility gate inside, owner and active chat in every read.
    app.use('/api/hiku', createHikuPicturesRouter(hiku));
    // S7: reports (card, CSV, print view) and the digest; the same visibility gate inside.
    app.use('/api/hiku', createHikuReportsRouter(hiku));
    // Documents: the pages Hiku wrote, owner only (HIKU_DOCUMENTS_ENABLED); the same gate inside.
    app.use('/api/hiku', createHikuDocumentsRouter(hiku));
    // M047 reads (R69): db.query and ashby.read; admins only, each on its own switch, the same gate inside.
    app.use('/api/hiku', createHikuReadsRouter(hiku));
    // M047 slice M: attention, memory and "My Hiku agents"; the same gate inside, owner in every query.
    app.use('/api/hiku', createHikuMineRouter(hiku));
    // R71: the two Ashby writes (each after Confirm, HIKU_ASHBY_WRITE_ENABLED) and the change log; admins only.
    app.use('/api/hiku', createHikuWritesRouter(hiku));
    // M047: thumbs up / down on a reply, and the admin read of them; the same gate inside, owner in every query.
    app.use('/api/hiku', createHikuFeedbackRouter(hiku));
  }

  // ── 401/403/429 error paths still carry existing headers (CORS/CSP) ─
  // Handled inline by the auth/rate-limit middleware, no stack traces.

  // ── Global error handlers (order matters: specific first) ─────────
  app.use(malformedJsonHandler);
  app.use(oversizedJsonHandler);
  app.use(multerErrorHandler);
  app.use(zodErrorHandler);
  app.use(finalErrorHandler);

  return app;
}
