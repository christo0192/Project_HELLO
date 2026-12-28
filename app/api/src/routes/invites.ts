/**
 * Candidate invite exchange and LiveKit room access.
 *
 * Invariants:
 * 1. Recruiter issuance requires an injected authenticated admin/interviewer
 *    context; both may invite to any session (M056).
 * 2. Invite token uses at least 256 random bits, plaintext returned once,
 *    only SHA-256 digest persisted. Exchange response does not distinguish
 *    unknown/expired/revoked/consumed tokens beyond a stable 4xx.
 * 3. Exchange creates/returns a short-lived opaque candidate access grant
 *    bound to exactly one candidate/session/room; only digest persisted.
 * 4. Room metadata, participant metadata and token metadata contain no
 *    candidate name/email/phone, resume facts, JD/role focus, screening
 *    template, transcript/scoring context, provider secrets, or access tokens.
 * 5. Exchange provisions a LiveKit room + authoritative egress just-in-time for
 *    a session still in `created` (the shape Ashby materialization produces).
 *    Provisioning runs AFTER the maintenance/consent/invite-validity gates and
 *    BEFORE the one-time invite is consumed, so every provisioning failure
 *    leaves the invite reusable and mints no grant and no LiveKit JWT.
 *    Sessions already `waiting`/`in_progress` are untouched and make no
 *    provider call. The candidate's valid invite plus a valid consent record
 *    IS the authorization for provisioning — there is no recruiter auth on
 *    this route.
 * 6. Recruiter issuance refuses an R1 session (call_sessions.interview_round_id
 *    set) with 409 `r1_session_not_invitable`, writing nothing. An R1 session is
 *    joined only through /api/r1/* (attempt token, consent re-check and health
 *    gate); a legacy invite for one would provision a marked R1 room and skip all
 *    three.
 *
 * DB migration 0007 tables: candidate_invites, candidate_access_grants.
 * Invite active = consumed_at IS NULL AND revoked_at IS NULL.
 * Consumed = consumed_at SET. Revoked = revoked_at SET.
 */

import { randomUUID } from 'node:crypto';
import { Router, Request, Response, NextFunction } from 'express';
import { supabase } from '../lib/supabase.js';
import { DbCallError, logDbError, mustRead } from '../lib/db-checked.js';
import { hasFullAccess } from '../lib/rbac.js';
import {
  generateInviteToken as mintInviteToken,
  hashInviteToken,
} from '../lib/invite-token.js';
import { env } from '../lib/env.js';
import { validateBody } from '../lib/validation.js';
import {
  inviteCreateSchema,
  inviteExchangeSchema,
  invitePreflightSchema,
  type InvitePreflightResponse,
} from '../schemas/invites.js';
import { createGrant } from '../lib/candidate-access.js';
import { readMaintenanceState, maintenanceBlockedBody } from '../lib/maintenance.js';
import type { InviteCreateResponse, InviteExchangeResponse } from '../schemas/invites.js';
import { TrackSource } from 'livekit-server-sdk';
import {
  provisionRoomForCreatedSession,
} from '../lib/room-provisioning.js';
import {
  accessTokenFor,
  r1LaneMismatch,
  requireBrowserLiveKitConfigured,
  roomServiceClientFor,
  type LiveKitEndpoint,
} from '../lib/livekit-endpoints.js';
import { validateInvite, STABLE_INVITE_ERROR } from '../lib/invite-validation.js';
import {
  browserOrchestrationGate,
  type BrowserWorkerGate,
} from '../lib/browser-orchestration.js';
import { legacyBrowserScreeningGuard } from '../lib/legacy-browser-screening.js';

export const invitesRouter = Router();

/**
 * The browser on-demand worker gate, or null when the naming+dispatch pairing
 * is OFF (design §2.3b B-i). Injectable so a test can drive both the ready and
 * the preparing paths without Fly/LiveKit; production defaults to the env-gated
 * `browserOrchestrationGate`, which returns null unless `workerOrchestration`
 * is on AND `browserAgentName` is set — i.e. the exchange flow is
 * byte-identical to today by default.
 */
let resolveBrowserGate: () => BrowserWorkerGate | null = () => browserOrchestrationGate();

/** Test seam: override the browser gate resolver. */
export function __setBrowserGateResolverForTest(
  resolver: () => BrowserWorkerGate | null,
): void {
  resolveBrowserGate = resolver;
}

// LiveKit configuration guard, deterministic room naming, PII-free room
// metadata and room/egress provisioning all live in lib/room-provisioning.ts,
// shared with POST /api/livekit/start. Do not re-implement them here.

// ── Token helpers ────────────────────────────────────────────────────
// Single implementation, shared with the Ashby runtime materializer — see
// lib/invite-token.ts. Do not re-implement invite crypto here.

const generateInviteToken = mintInviteToken;
const hashToken = hashInviteToken;

const STABLE_EXPIRY_MSG = 'invite_token_invalid_or_expired';

// Same-bearer re-exchange grace window (RCA 2026-09-06): how long after the
// consume CAS the SAME invite token may be re-presented and get the join
// re-issued instead of a 404. Matches the candidate access grant TTL (5 min) —
// past it, a consumed invite is terminal exactly as before.
const CONSUMED_REEXCHANGE_WINDOW_MS = 5 * 60_000;

/**
 * Drain exception for the retired legacy lane (plan section 8.5, PR-L).
 *
 * While LEGACY_BROWSER_SCREENING_ENABLED=false every exchange answers 410 EXCEPT
 * the same-bearer re-exchange of an invite that was consumed within the grace
 * window above and is not revoked. That candidate already started this session;
 * letting the existing grace path re-issue their join is how an already-issued
 * live session finishes. A never-consumed, unknown, malformed or revoked token
 * is not part of the drain and gets the 410. Consulted only while retired, so
 * the enabled path performs no extra read. Any lookup error answers "not
 * allowed": retirement fails closed.
 *
 * Expiry, consent, session joinability and the consume CAS are NOT re-decided
 * here; the unchanged handler below owns them, so a drained exchange can never
 * succeed where the pre-retirement handler would have refused.
 */
async function isDrainReExchange(req: Request): Promise<boolean> {
  const token = (req.body as { token?: unknown } | undefined)?.token;
  if (typeof token !== 'string' || !/^[a-f0-9]{64}$/.test(token)) return false;
  const { data, error } = await supabase
    .from('candidate_invites')
    .select('consumed_at, revoked_at')
    .eq('token_digest', hashToken(token))
    .maybeSingle();
  if (error || !data || data.consumed_at === null || data.revoked_at !== null) return false;
  const consumedAtMs = new Date(data.consumed_at as string).getTime();
  return Number.isFinite(consumedAtMs)
    && Date.now() - consumedAtMs <= CONSUMED_REEXCHANGE_WINDOW_MS;
}

// ── Interivewer auth context ─────────────────────────────────────────

export interface InviteRequestContext {
  interviewer_id: string;
  /** May invite to any session, not only their own: admin and interviewer (`hasFullAccess`). */
  any_session?: boolean;
}

/**
 * Injected middleware guard for invite issuance.
 * Codex wires the actual auth extractor; this casts a wide net
 * that rejects unauthenticated requests.
 */
export function requireInviteAuth(
  getContext: (req: Request) => InviteRequestContext | null,
) {
  return (req: Request, res: Response, next: NextFunction) => {
    const ctx = getContext(req);
    if (!ctx) {
      return res.status(401).json({ error: 'authentication_required' });
    }
    (req as any)._inviteContext = ctx;
    next();
  };
}

// ── POST /api/livekit/invite ─────────────────────────────────────────
// Recruiter/admin issues a one-time invite token.
// Guard: requireInviteAuth injected by Codex.

invitesRouter.post(
  '/invite',
  legacyBrowserScreeningGuard({ route: 'invite' }),
  requireInviteAuth((req) => {
    const user = req.authUser;
    if (!user || !hasFullAccess(user.appRole)) return null;
    return { interviewer_id: user.id, any_session: true };
  }),
  validateBody(inviteCreateSchema),
  async (req, res, next) => {
    try {
      requireBrowserLiveKitConfigured();
      const inviteCtx: InviteRequestContext | undefined = (req as any)._inviteContext;
      if (!inviteCtx) {
        return res.status(401).json({ error: 'authentication_required' });
      }

      const { candidate_id, session_id } = req.body as { candidate_id: string; session_id: string };

      // Validate session exists
      const { data: session, error: sessionErr } = await supabase
        .from('call_sessions')
        .select('id, candidate_id, status, external_call_id, owner_id, interview_round_id')
        .eq('id', session_id)
        .single();

      if (sessionErr || !session) {
        return res.status(404).json({ error: 'session_not_found' });
      }

      if (session.candidate_id !== candidate_id) {
        return res.status(403).json({ error: 'candidate_mismatch' });
      }

      // SEC-04 ownership: a context without `any_session` may invite only to the
      // session it owns. owner_id is set at session creation.
      if (!inviteCtx.any_session && session.owner_id !== inviteCtx.interviewer_id) {
        return res.status(403).json({ error: 'owner_mismatch' });
      }

      // R1 lane fence: a session bound to an interview round is joined ONLY via
      // /api/r1/*. Issuing a legacy invite for it would let the exchange
      // provision a marked R1 room (BROWSER_LIVEKIT_TARGET=r1) while skipping the
      // R1 attempt token, the consent re-check and the health gate. Refused after
      // the ownership check (no existence/lane oracle for non-owners) and before
      // any write, so no invite row is created.
      if (session.interview_round_id != null) {
        return res.status(409).json({ error: 'r1_session_not_invitable' });
      }

      // Only allow inviting for non-terminal sessions
      if (session.status !== 'created' && session.status !== 'waiting') {
        return res.status(409).json({ error: 'session_not_available' });
      }

      // Generate invite token (256 bits)
      const token = generateInviteToken();
      const digest = hashToken(token);
      const expiresAt = new Date(Date.now() + 24 * 60 * 60 * 1000); // 24h TTL

      // Persist only the SHA-256 digest into candidate_invites (migration 0007)
      // consumed_at NULL = active; revoked_at NULL = not revoked.
      const { error: insertErr } = await supabase
        .from('candidate_invites')
        .insert({
          token_digest: digest,
          candidate_id,
          session_id,
          created_by: inviteCtx.interviewer_id,
          expires_at: expiresAt.toISOString(),
          // consumed_at, revoked_at default NULL in DB
        });

      if (insertErr) {
        return next(new Error('failed to create invite token'));
      }

      // Return plaintext token exactly once
      res.status(201).json({ token, expires_at: expiresAt.toISOString() } satisfies InviteCreateResponse);
    } catch (error) {
      next(error);
    }
  },
);

/**
 * Phase 9 L4 — server-authoritative consent gate for the exchange route.
 *
 * Runs BEFORE the atomic invite-consume CAS so an unconsumed invite can be
 * retried once consent is granted. Fails closed on:
 *  - maintenance mode (new joins blocked; consent submission itself remains
 *    allowed — this gate never touches consent writes),
 *  - missing/inactive consent template,
 *  - latest consent record NOT granted, or expired,
 *  - granted consents missing a template-required type.
 *
 * The LATEST consent record is fetched REGARDLESS of status so a later
 * declined/withdrawn/expired record overrides an older grant.
 */
async function checkExchangeConsentGate(invite: {
  candidate_id: string;
}): Promise<{ ok: true } | { ok: false; code: 'maintenance' | 'consent_required' }> {
  const state = await readMaintenanceState();
  if (!state.ok || state.enabled) {
    // DB read failure also fails closed for a new-join gate.
    return { ok: false, code: 'maintenance' };
  }

  // Latest record regardless of status — a later declined/withdrawn/expired
  // record overrides an older grant. A failed read is an error to retry, never
  // "you did not agree": the join is refused either way and the invite kept.
  const latest = await mustRead('join_consent_read_failed', supabase
    .from('consent_records')
    .select('status, consents, expires_at')
    .eq('candidate_id', invite.candidate_id)
    .order('created_at', { ascending: false })
    .limit(1)
    .maybeSingle());

  const hasValidGrant =
    latest &&
    latest.status === 'granted' &&
    (!latest.expires_at || new Date(latest.expires_at) > new Date());

  // Active Legal-approved template is required — absence fails closed.
  const template = await mustRead('join_consent_template_read_failed', supabase
    .from('consent_templates')
    .select('required_consents')
    .eq('is_active', true)
    .order('version', { ascending: false })
    .limit(1)
    .maybeSingle());

  if (!hasValidGrant || !template) {
    return { ok: false, code: 'consent_required' };
  }

  const granted: string[] = Array.isArray(latest.consents) ? latest.consents : [];
  const required: string[] = Array.isArray(template.required_consents)
    ? template.required_consents
    : [];
  const missing = required.filter((r) => !granted.includes(r));
  if (missing.length > 0) {
    return { ok: false, code: 'consent_required' };
  }

  return { ok: true };
}

// ── POST /api/livekit/preflight ──────────────────────────────────────
// Candidate gets short-lived credentials for a disposable microphone-only
// diagnostic room. This path never consumes the invite or touches the session.
invitesRouter.post(
  '/preflight',
  legacyBrowserScreeningGuard({ route: 'preflight' }),
  validateBody(invitePreflightSchema),
  async (req, res, next) => {
    let diagnosticRoom: string | null = null;
    let endpoint: LiveKitEndpoint | null = null;
    try {
      endpoint = requireBrowserLiveKitConfigured();
      const { invite_token } = req.body as { invite_token: string };
      const result = await validateInvite(invite_token);
      if (!result.ok) return res.status(404).json({ error: STABLE_INVITE_ERROR });

      const maintenance = await readMaintenanceState();
      if (!maintenance.ok || maintenance.enabled) {
        return res.status(503).json(maintenanceBlockedBody());
      }

      const latest = await mustRead('preflight_consent_read_failed', supabase
        .from('consent_records')
        .select('status, consents, expires_at')
        .eq('candidate_id', result.invite.candidate_id)
        .order('created_at', { ascending: false })
        .limit(1)
        .maybeSingle());
      const template = await mustRead('preflight_consent_template_read_failed', supabase
        .from('consent_templates')
        .select('required_consents')
        .eq('is_active', true)
        .order('version', { ascending: false })
        .limit(1)
        .maybeSingle());
      const granted = latest?.status === 'granted' &&
        (!latest.expires_at || new Date(latest.expires_at) > new Date());
      const required = Array.isArray(template?.required_consents)
        ? template.required_consents as string[] : [];
      const consents = Array.isArray(latest?.consents) ? latest.consents as string[] : [];
      if (!granted || !template || required.length === 0 || required.some((type) => !consents.includes(type))) {
        return res.status(409).json({ error: 'consent_required' });
      }

      const rooms = roomServiceClientFor(endpoint);
      diagnosticRoom = `preflight-${randomUUID()}`;
      await rooms.createRoom({
        name: diagnosticRoom,
        emptyTimeout: 45,
        departureTimeout: 15,
        maxParticipants: 1,
        metadata: JSON.stringify({ channel: 'preflight', schema: 1 }),
      });

      const expiresAt = new Date(Date.now() + 2 * 60 * 1000);
      const token = accessTokenFor(endpoint, {
        identity: `preflight-${randomUUID()}`,
        ttl: '2m',
      });
      token.addGrant({
        room: diagnosticRoom,
        roomJoin: true,
        canPublish: true,
        canPublishSources: [TrackSource.MICROPHONE],
        canSubscribe: false,
        canPublishData: false,
      });
      const response: InvitePreflightResponse = {
        url: endpoint.url,
        livekit_token: await token.toJwt(),
        expires_at: expiresAt.toISOString(),
        policy_version: 'voice-v1',
      };
      res.set('Cache-Control', 'no-store').json(response);
    } catch (error) {
      if (diagnosticRoom && endpoint) {
        await roomServiceClientFor(endpoint)
          .deleteRoom(diagnosticRoom).catch(() => undefined);
      }
      next(error);
    }
  },
);

// ── POST /api/livekit/exchange ───────────────────────────────────────
// Candidate exchanges an invite token for a short-lived access grant.

invitesRouter.post(
  '/exchange',
  legacyBrowserScreeningGuard({ route: 'exchange', allowDrain: isDrainReExchange }),
  validateBody(inviteExchangeSchema),
  async (req, res, next) => {
    try {
      const endpoint = requireBrowserLiveKitConfigured();
      const { token } = req.body as { token: string };
      const digest = hashToken(token);

      // Step 1: Fetch invite row from candidate_invites (migration 0007).
      // Active = consumed_at IS NULL AND revoked_at IS NULL.
      const { data: invite, error: fetchErr } = await supabase
        .from('candidate_invites')
        .select('id, candidate_id, session_id, expires_at, consumed_at, revoked_at')
        .eq('token_digest', digest)
        .single();

      // Stable 4xx — never distinguish unknown/expired/revoked/consumed.
      if (fetchErr || !invite) {
        return res.status(404).json({ error: STABLE_EXPIRY_MSG });
      }

      // Check expiry
      if (new Date(invite.expires_at) < new Date()) {
        return res.status(404).json({ error: STABLE_EXPIRY_MSG });
      }

      // Revoked is always terminal.
      if (invite.revoked_at !== null) {
        return res.status(404).json({ error: STABLE_EXPIRY_MSG });
      }

      // ── Same-bearer re-exchange grace (RCA 2026-09-06) ──────────────────
      // The on-demand worker gate can hold an exchange open for tens of
      // seconds while a machine cold-boots. A refresh / second click during
      // that wait races the winner at the consume CAS: the winner's 200 (with
      // the only token) lands on the request the candidate ABANDONED, the
      // survivor loses the CAS and 404s, and the one-time invite is burned —
      // the interview becomes permanently unjoinable while the dispatched
      // agent sits alone in the room (observed live: grant minted 18:07:35,
      // candidate never joined). Presenting the SAME secret bearer token again
      // within a short window is the same authorization, not a replay by a
      // third party — so re-issue idempotently instead of 404ing. Wrong
      // tokens, revoked invites, expiry, and stale (post-window) retries are
      // unchanged 404s, and the consent gate below still runs on this path.
      // The winner already ensured a ready worker AND dispatched it (consume
      // happens after dispatch), so re-issue does NOT re-enter the worker
      // gate — no duplicate dispatch, no second machine.
      const consumedAtMs = invite.consumed_at === null
        ? null
        : new Date(invite.consumed_at).getTime();
      const isGraceReExchange = consumedAtMs !== null
        && Date.now() - consumedAtMs <= CONSUMED_REEXCHANGE_WINDOW_MS;
      if (consumedAtMs !== null && !isGraceReExchange) {
        return res.status(404).json({ error: STABLE_EXPIRY_MSG });
      }

      // ── Fence 7: an R1 candidate token REQUIRES the orchestration gate ───
      // With BROWSER_LIVEKIT_TARGET=r1 the gate is what proves a ready worker
      // registered on the R1 endpoint (host match) and dispatches it. The gate
      // is null whenever WORKER_ORCHESTRATION is off or BROWSER_AGENT_NAME is
      // empty/malformed — a documented rollback lever — and without it this
      // route would skip readiness AND the host check and mint an R1 token for
      // a room with no worker dispatched. So on r1 a null gate FAILS CLOSED: no
      // token, no grant, no room provisioned, the invite stays unconsumed. This
      // runs before the consent gate/provisioning and also covers the grace
      // re-exchange below, which re-mints without re-entering the gate. Cloud
      // never takes this branch: the gate is resolved at Step 2c exactly as
      // before.
      const r1Gate = endpoint.target === 'r1' ? resolveBrowserGate() : undefined;
      if (r1Gate === null) {
        return res.status(503).json({ error: 'screening_room_unavailable' });
      }

      // Phase 9 L4: server-authoritative consent gate BEFORE the atomic CAS
      // consume. Maintenance blocks new joins (503) and missing/declined/
      // withdrawn/expired consent or a missing/inactive template fails closed
      // (409 consent_required). In both cases the invite is left unconsumed so
      // a later grant/retry can still succeed.
      const gate = await checkExchangeConsentGate(invite);
      if (!gate.ok) {
        if (gate.code === 'maintenance') {
          return res.status(503).json(maintenanceBlockedBody());
        }
        return res.status(409).json({ error: 'consent_required' });
      }

      // Step 2: Look up session for room name BEFORE consuming the one-time
      // invite. If the session is no longer joinable, the candidate may retry
      // after ops/admin fixes session state without the token being burned.
      // A failed read is not a dead link: "expired" would make the candidate stop trying.
      const session = await mustRead('join_session_read_failed', supabase
        .from('call_sessions')
        .select('id, external_call_id, status, interview_round_id')
        .eq('id', invite.session_id)
        .single());

      if (!session) {
        return res.status(404).json({ error: STABLE_EXPIRY_MSG });
      }

      const sessionStatus = session.status as string;
      let roomName: string;

      // ── Lane fence (R1) ─────────────────────────────────────────────────
      // The same session/endpoint agreement `provisionRoomForCreatedSession` enforces for
      // a JIT room must hold for a session whose room ALREADY exists (recruiter `/start`
      // before a flip): otherwise a token for the other lane's SFU would be minted, the
      // candidate would land in an auto-created unmarked room, and the worker would refuse
      // and delete it while the invite is consumed. Checked before any branch, before the
      // worker gate, the invite consume and any token. Terminal sessions keep the stable
      // 404 below. Legacy sessions on the Cloud endpoint (no round, no R1 target) never
      // mismatch, so that path is unchanged.
      if (
        (sessionStatus === 'created'
          || sessionStatus === 'waiting'
          || sessionStatus === 'in_progress')
        && r1LaneMismatch(session.interview_round_id as string | null, endpoint)
      ) {
        return res.status(503).json({ error: 'screening_room_unavailable' });
      }

      if (
        (sessionStatus === 'waiting' || sessionStatus === 'in_progress')
        && session.external_call_id
      ) {
        // Already provisioned (the recruiter `/start` path, or a concurrent
        // exchange that got here first). Untouched — no provider call.
        roomName = session.external_call_id as string;
      } else if (sessionStatus === 'created' && !isGraceReExchange) {
        // ── Step 2b: JIT room provisioning ────────────────────────────────
        // Ashby materialization creates exactly one `created` session with a
        // NULL external_call_id and no room. Provision it now — AFTER the
        // maintenance + consent + invite-validity gates above and BEFORE the
        // one-time invite is consumed, so any failure leaves the invite
        // reusable. The room/egress therefore start at join time, not when the
        // 24h link was minted, which is also what keeps the empty-room timeout
        // meaningful.
        //
        // Quota: this path deliberately does NOT reserve a launch-capacity
        // slot. Quota is reserved at session-creation time on `/start`;
        // charging it here would fail a candidate's click with a 409 after HR
        // already promised the interview, and would double-count once
        // materialization reserves. Residual (documented, not bypassed):
        // Ashby-materialized sessions are currently created outside quota
        // accounting — see docs/runbooks/ashby-room-provisioning.md.
        const provisioned = await provisionRoomForCreatedSession(
          session.id as string,
          'existing_session',
          { endpoint, interviewRoundId: session.interview_round_id as string | null },
        );
        if (!provisioned.ok) {
          if (provisioned.code === 'provider_failed') {
            // Transient provider/storage failure. The session stays `created`
            // and the invite stays unconsumed — the candidate can retry. No
            // grant and no LiveKit JWT are minted, so nobody can join a room
            // whose authoritative recording did not start.
            return res.status(503).json({ error: 'screening_room_unavailable' });
          }
          // `not_joinable`: a concurrent actor moved the row somewhere we
          // cannot join. Stable 4xx, invite unconsumed.
          return res.status(404).json({ error: STABLE_EXPIRY_MSG });
        }
        roomName = provisioned.roomName;
      } else {
        // Terminal/failed/expired/cancelled — never provisionable.
        return res.status(404).json({ error: STABLE_EXPIRY_MSG });
      }

      // ── Step 2c: READY-BEFORE-DISPATCH browser worker gate ──────────────
      // design §2.3b B-i. When on-demand orchestration is on AND the browser
      // worker is NAMED (browserAgentName set), the pool is scaled to zero, so
      // before we mint a join token we must (1) confirm a machine STARTED,
      // REGISTERED and READY for THIS session, then (2) EXPLICITLY dispatch the
      // named worker into the room. Naming stops auto-dispatch, so the explicit
      // dispatch is introduced in the SAME gate — never a token into an
      // agent-less room.
      //
      // Ordered BEFORE the one-time invite is consumed (Step 3) so any
      // non-ready verdict — no_capacity / timeout / error, or a failed dispatch
      // — leaves the invite REUSABLE and returns a "preparing/try-again" status
      // (202) instead of a broken join. The candidate is shown "Preparing your
      // interview…" and retries; the reaper stops any machine we claimed.
      //
      // OFF (default) ⇒ `gate` is null: the block is skipped entirely, the
      // unnamed worker auto-dispatches, and this path is byte-identical to
      // today. `disabled` (the service's own flag-off answer) is treated like a
      // null gate.
      const browserGate = r1Gate !== undefined ? r1Gate : resolveBrowserGate();
      let gatedMachineId: string | undefined;
      if (browserGate !== null && !isGraceReExchange) {
        const ready = await browserGate.ensureReadyWorker({ sessionId: session.id as string });
        if (ready.status === 'ready') {
          gatedMachineId = ready.machineId;
          const dispatched = await browserGate.dispatch({ sessionId: session.id as string, roomName });
          if (!dispatched) {
            // The worker is ready but the room could not be given an agent.
            // Release the claim and defer — never mint a token into an
            // agent-less room. Invite stays unconsumed.
            await browserGate.releaseWorker({ machineId: gatedMachineId, sessionId: session.id as string });
            return res.status(202).json({ status: 'preparing' });
          }
        } else if (ready.status !== 'disabled' || endpoint.target === 'r1') {
          // no_capacity | timeout | error — the service already released/stopped
          // any machine it claimed for this session (invariant I2), so there is
          // nothing to release here. Defer with the invite unconsumed.
          //
          // `disabled` on the R1 target (fence 7) is deferred too: the service
          // says its flag is off, so nothing was readied or dispatched, and an
          // R1 token must never be minted without both.
          return res.status(202).json({ status: 'preparing' });
        }
        // status === 'disabled' on Cloud falls through: the service's flag is
        // off, so the gate is inert and the exchange proceeds exactly as with no
        // gate.
      }

      // Step 3: Atomic CAS — update consumed_at where consumed_at IS NULL.
      // Skipped on a grace re-exchange: the invite is already consumed and the
      // same bearer is being re-issued idempotently (see the grace block above).
      if (!isGraceReExchange) {
        const nowIso = new Date().toISOString();
        const { data: consumed, error: consumeErr } = await supabase
          .from('candidate_invites')
          .update({ consumed_at: nowIso })
          .eq('id', invite.id)
          .is('consumed_at', null)
          .is('revoked_at', null)
          .gt('expires_at', nowIso)
          .select('id');

        if (consumeErr || !consumed || consumed.length === 0) {
          // CAS failed — a CONCURRENT request just consumed this token (both
          // raced inside the same exchange window). That racer is the same
          // bearer: fall through to re-issue (grace semantics) instead of
          // burning the interview with a 404, but ONLY when the consume is
          // fresh — re-read and bound by the same window.
          const fresh = await mustRead('invite_state_read_failed', supabase
            .from('candidate_invites')
            .select('consumed_at, revoked_at')
            .eq('id', invite.id)
            .single());
          const freshConsumedMs = fresh?.consumed_at
            ? new Date(fresh.consumed_at as string).getTime() : null;
          const raceGrace = !!fresh && fresh.revoked_at === null
            && freshConsumedMs !== null
            && Date.now() - freshConsumedMs <= CONSUMED_REEXCHANGE_WINDOW_MS;
          if (!raceGrace) {
            // The write itself failed and the invite is still unused: the same link works on the next try.
            if (consumeErr) {
              logDbError('error', 'invite_consume_failed', consumeErr);
              throw new DbCallError('invite_consume_failed', consumeErr);
            }
            return res.status(404).json({ error: STABLE_EXPIRY_MSG });
          }
        }
      }

      // Step 4: Create short-lived opaque candidate access grant (candidate_access_grants)
      const grant = await createGrant({
        candidate_id: invite.candidate_id,
        session_id: invite.session_id,
        room_name: roomName,
      });

      // Step 5: Build minimal LiveKit JWT (short TTL, one room, no admin)
      const livekitToken = await buildCandidateToken(
        endpoint,
        invite.candidate_id,
        invite.session_id,
        roomName,
      );

      // The claimed browser machine (when the gate is on) is released at
      // session end — the terminal transition + the reaper own its lifecycle,
      // exactly as the phone path leaves release to the terminal handler and
      // the reaper backstop. We do NOT release here: the session is now live.
      void gatedMachineId;

      res.status(200).json({
        grant_token: grant.grantToken,
        url: endpoint.url,
        room_name: roomName,
        session_id: invite.session_id,
        expires_at: grant.expiresAt.toISOString(),
        livekit_token: livekitToken,
      } satisfies InviteExchangeResponse);
    } catch (error) {
      next(error);
    }
  },
);

// ── POST /api/livekit/grant/recording ────────────────────────────────
// Validate grant and return short-lived signed recording URL.

/** Validate only the candidate grant.  The LiveKit route deliberately does this
 * before its R1 fence so invalid legacy credentials retain their old response
 * and never cause an R1 lookup. */
export async function validateRecordingGrant(
  grantToken: string,
  sessionId: string,
): Promise<void> {
  const { validateGrant } = await import('../lib/candidate-access.js');
  const validation = await validateGrant(grantToken);
  if (!validation.ok || validation.payload.session_id !== sessionId) {
    throw Object.assign(new Error('ERR_GRANT_BINDING'), { statusCode: 403 });
  }
}

export async function handleRecordingGrant(
  grantToken: string,
  sessionId: string,
): Promise<{ url: string }> {
  await validateRecordingGrant(grantToken, sessionId);

  // Look up recording object key from session
  const session = await mustRead('grant_recording_read_failed', supabase
    .from('call_sessions')
    .select('recording_object_key')
    .eq('id', sessionId)
    .single());

  if (!session || !session.recording_object_key) {
    throw Object.assign(new Error('recording_not_found'), { statusCode: 404 });
  }

  // Mint short-TTL signed URL (5 minutes)
  const { data, error: signErr } = await supabase.storage
    .from(env.recordingsBucket)
    .createSignedUrl(session.recording_object_key as string, 5 * 60);

  if (signErr || !data?.signedUrl) {
    throw Object.assign(new Error('failed_to_generate_url'), { statusCode: 500 });
  }

  return { url: data.signedUrl };
}

// ── Build minimal LiveKit candidate token ────────────────────────────

async function buildCandidateToken(
  endpoint: LiveKitEndpoint,
  candidateId: string,
  sessionId: string,
  roomName: string,
): Promise<string> {
  const token = accessTokenFor(endpoint, {
    identity: `candidate-${candidateId.slice(0, 8)}-${sessionId.slice(0, 8)}`,
    ttl: '5m',
  });

  token.addGrant({
    room: roomName,
    roomJoin: true,
    canPublish: true,
    canSubscribe: true,
    canPublishData: true,
  });

  return await token.toJwt();
}
