/**
 * Shared fail-closed LiveKit room + authoritative-egress provisioner.
 *
 * Single implementation used by BOTH:
 *   - POST /api/livekit/start  — recruiter starts a brand-new session
 *     (`mode: 'new_session'`), and
 *   - POST /api/livekit/exchange — a candidate joins an EXISTING `created`
 *     session that no route has provisioned yet (`mode: 'existing_session'`).
 *     Ashby materialization inserts exactly one `created` session with a NULL
 *     external_call_id; without JIT provisioning here every Ashby invite is
 *     unexchangeable.
 *
 * This module NEVER creates or rebinds a session row. It provisions the room
 * for the session id it is given, then performs the `created` → `waiting`
 * compare-and-set that publishes external_call_id.
 *
 * Invariants:
 *  1. Room metadata is minimal and carries no candidate PII (session id, room
 *     name, correlation id and, for an R1 room, the `lane: r1` routing marker
 *     and, for a Meet bridge join, the channel and the bridge identity)
 *     — mirrors invites.ts invariant 4.
 *  2. Cloud authoritative egress is started BEFORE the session is published as
 *     joinable. R1 records in-worker and explicitly skips egress because its
 *     SFU has none. For Cloud, an enabled egress start failure aborts
 *     provisioning; when disabled (and not required), the documented
 *     browser-fallback rule applies unchanged — `startAuthoritativeRecording`
 *     owns that policy and `authoritativeRecordingEnabled()` already throws
 *     when a required egress is disabled.
 *  3. Egress is never started twice for one session:
 *     `startAuthoritativeRecording` short-circuits on a linked
 *     recording_egress_id and links its own id with an `is null` CAS.
 *  4. `existing_session` mode NEVER deletes a room and NEVER terminates the
 *     session on a provider error — the candidate's invite is still unconsumed
 *     and the join must stay retryable. Stopping a loud failure must not make
 *     it a silent one. "Nobody owns this room" is not a decidable property
 *     from outside a transaction (see reapUnownedRoom's removal below), so
 *     the mode simply never deletes; an orphan room self-reaps at
 *     ROOM_EMPTY_TIMEOUT_SEC and no token was ever minted for it.
 *  5. The R1 lane marker (`lane:r1` room metadata, which authorizes a worker to
 *     run R1) is derived from the SESSION (an R1 round: `interviewRoundId`), never
 *     from the endpoint alone, in two rules:
 *       - The R1 exchange (`lane: 'r1'`, routes/r1-candidate.ts) marks its room on
 *         EITHER SFU, the R1 SFU or the Cloud fallback, but only for an R1 round
 *         session: it REQUIRES a non-empty `interviewRoundId`, otherwise it fails
 *         closed as `r1_lane_mismatch` before any provider call.
 *       - Every other caller keeps the agreement rule: the marker is set only when
 *         an R1 round session meets the R1 endpoint, and a disagreement either way
 *         fails closed (`r1_lane_mismatch`) before any provider call, so a legacy
 *         session is never marked just because the endpoint is R1, and an R1 round
 *         is never left unmarked on the Cloud endpoint by those callers. Cloud room
 *         args stay byte-identical.
 *     The agreement predicate (`r1LaneMismatch`) also guards the legacy
 *     `/api/livekit/exchange` route for a session whose room already exists, so no
 *     token is ever minted across a lane mismatch.
 *  6. `existing_session` is idempotent for a session that is already `waiting` with
 *     this room: the create converges the marker and limits on an existing room
 *     (or re-creates a lapsed one), the `created` -> `waiting` CAS reports a conflict
 *     and the re-read adopts it (`adopted: true`). The R1 exchange relies on this to
 *     re-assert the marked room of a `waiting` attempt on every rejoin.
 *  7. M034, dark: a Meet bridge join (`meet`, plain values set only by the R1
 *     exchange for the Meet bridge) adds `channel: meet` and the bridge identity to
 *     the marked room, after the lane key, so the worker can check them against its
 *     dispatch. It REQUIRES `lane: 'r1'`, an R1 round session and an identity that
 *     names this session (`meetBridgeIdentityValid`); anything else fails closed as
 *     `r1_lane_mismatch` before any provider call. Without `meet` every room, R1
 *     or not, is byte-identical. This module never imports lib/r1.
 */

import { supabase } from './supabase.js';
import { isNoRow, logDbError } from './db-checked.js';
import { getCorrelationId } from './correlation.js';
import { startAuthoritativeRecording } from './recording-egress.js';
import { transitionSession } from './session-lifecycle.js';
import {
  cloudLiveKitEndpoint,
  R1_LANE_MISMATCH_ERROR,
  r1LaneMismatch,
  requireLiveKitEndpointConfigured,
  roomServiceClientFor,
  type LiveKitEndpoint,
} from './livekit-endpoints.js';

/** Room lifetime with nobody connected, in seconds. */
export const ROOM_EMPTY_TIMEOUT_SEC = 10 * 60;
/** Candidate + agent + head-room. */
export const ROOM_MAX_PARTICIPANTS = 4;
/** Server-authored R1 marker; a worker refuses a marked room without its mode gate. */
export const R1_ROOM_METADATA_LANE_KEY = 'lane';
export const R1_ROOM_METADATA_LANE_VALUE = 'r1';
/**
 * R1 rooms outlive the candidate's departure by the worker's 90 s rejoin grace plus a
 * 30 s margin. LiveKit's server default (20 s) would close the room, and cancel the
 * agent job, before the reconnect window ends. Set for every marked R1 room (the R1
 * exchange marks on either SFU); unmarked Cloud/legacy rooms never set it.
 */
export const R1_ROOM_DEPARTURE_TIMEOUT_SEC = 120;

export function requireLiveKitConfigured(): void {
  requireLiveKitEndpointConfigured(cloudLiveKitEndpoint());
}

/** Deterministic room name — derived from the session id, never stored state. */
export function roomNameForSession(sessionId: string): string {
  return `screening-${sessionId}`;
}

/** M034: the Meet bridge participant identity, `meet-<first 8 hex of the session id>`. */
export const MEET_BRIDGE_IDENTITY_PATTERN = /^meet-[0-9a-f]{8}$/;

/**
 * M034, dark: is `identity` the Meet bridge identity of THIS session? It must match
 * `MEET_BRIDGE_IDENTITY_PATTERN` (lower-case hex only) and equal `meet-` plus the first 8
 * characters of the session id, the rule the R1 exchange mints the bridge token with and
 * the rule the worker checks before it binds the bridge participant. A non-string, another
 * session's identity, or a candidate identity is false. Shared by the dispatch metadata
 * (lib/browser-orchestration.ts) and the room mirror below, so the two cannot drift.
 */
export function meetBridgeIdentityValid(sessionId: unknown, identity: unknown): boolean {
  return typeof sessionId === 'string'
    && typeof identity === 'string'
    && MEET_BRIDGE_IDENTITY_PATTERN.test(identity)
    && identity === `meet-${sessionId.slice(0, 8)}`;
}

/**
 * Minimal, PII-free room metadata. Denylisted fields (candidate name/email/
 * phone, resume facts, JD/role focus, template, transcript/scoring context,
 * provider secrets, access tokens) are structurally absent.
 *
 * `meet` (M034, an R1 room only) appends `channel: 'meet'` and `candidate_identity`
 * AFTER the lane key: the mirror of the Meet dispatch metadata that the worker checks
 * before it binds the bridge participant. Ignored for any other lane. Without it the
 * string is exactly what it was before M034. The caller validates the identity
 * (`provisionRoomForCreatedSession` refuses a bad one before any provider call).
 */
export function buildMinimalRoomMetadata(
  sessionId: string,
  roomName: string,
  lane: LiveKitEndpoint['target'] = 'cloud',
  meet?: { candidateIdentity: string },
): string {
  const metadata = {
    session_id: sessionId,
    room_name: roomName,
    correlation_id: getCorrelationId() ?? undefined,
    ...(lane === 'r1'
      ? { [R1_ROOM_METADATA_LANE_KEY]: R1_ROOM_METADATA_LANE_VALUE }
      : {}),
    ...(lane === 'r1' && meet
      ? { channel: 'meet', candidate_identity: meet.candidateIdentity }
      : {}),
  };
  return JSON.stringify(metadata);
}

export interface RoomServiceClientLike {
  createRoom(options: {
    name: string;
    emptyTimeout: number;
    maxParticipants: number;
    metadata: string;
    /** R1 rooms only; omitted (not undefined) for Cloud so legacy args stay byte-identical. */
    departureTimeout?: number;
  }): Promise<unknown>;
  updateRoomMetadata(room: string, metadata: string): Promise<unknown>;
  deleteRoom(room: string): Promise<unknown>;
}

export interface ProvisionRoomDeps {
  rooms?: RoomServiceClientLike;
  /**
   * Browser-only endpoint override. Omitted means the permanent Cloud default,
   * preserving callers such as the phone room path exactly as before.
   */
  endpoint?: LiveKitEndpoint;
  /**
   * Used ONLY by the `existing_session` adopt re-read. Room creation and the
   * `created` → `waiting` CAS go through `transitionSession`, which holds its
   * own module-level Supabase client, so `new_session` mode never reads this.
   * Injecting it does not redirect every database access.
   */
  db?: typeof supabase;
  startRecording?: typeof startAuthoritativeRecording;
  /**
   * `call_sessions.interview_round_id` of the session being provisioned. A non-empty
   * value marks an R1 round session. Without `lane: 'r1'` (the legacy invite exchange
   * and every other caller) the room is marked `lane:r1` only when that agrees with the
   * selected endpoint; a disagreement in either direction (an R1 round on a non-R1
   * endpoint, or a legacy session on the R1 endpoint) fails provisioning closed as
   * `r1_lane_mismatch`, before any provider call.
   */
  interviewRoundId?: string | null;
  /**
   * Set by the R1 exchange only (routes/r1-candidate.ts), which has authenticated an R1
   * attempt. An R1 room is always marked `lane: r1`, never runs LiveKit egress and uses
   * the R1 room limits, on whichever SFU `browserLiveKitEndpoint()` selected: the R1 SFU,
   * or the Cloud fallback. It REQUIRES a non-empty `interviewRoundId` (the session must be
   * an R1 round session) or provisioning fails closed as `r1_lane_mismatch`. Omitted for
   * every other caller, so the browser and phone rooms are provisioned exactly as before.
   */
  lane?: 'r1';
  /**
   * M034, dark: set ONLY by the R1 exchange for a Meet bridge join, with plain values (this
   * module never imports lib/r1). The marked room then also carries `channel: 'meet'` and
   * `candidate_identity` (invariant 7). It REQUIRES `lane: 'r1'`, a non-empty
   * `interviewRoundId` and the identity of THIS session (`meetBridgeIdentityValid`), or
   * provisioning fails closed as `r1_lane_mismatch` before any provider call. Omitted for
   * every browser and phone room, whose arguments stay byte-identical.
   */
  meet?: { candidateIdentity: string };
}

/** R1 rooms hold one candidate and one agent; the third seat is head-room (plan 4 step 7). */
export const R1_ROOM_EMPTY_TIMEOUT_SEC = 180;
export const R1_ROOM_MAX_PARTICIPANTS = 3;

export type ProvisionRoomMode = 'new_session' | 'existing_session';

export type ProvisionRoomResult =
  /** Room + egress ready and the session is `waiting` (or a concurrent
   *  provisioner won and we adopted its identical room). */
  | { ok: true; roomName: string; adopted: boolean }
  /** LiveKit room create/update or authoritative egress failed. */
  | {
      ok: false;
      code: 'provider_failed';
      roomName: string;
      error: Error;
      /** new_session only: the row was moved to `failed`. */
      terminated: boolean;
      /** new_session only: termination itself failed → reconciliation. */
      terminateFailed: boolean;
    }
  /** new_session only: another actor transitioned the row first. */
  | { ok: false; code: 'transition_conflict'; roomName: string; cleanupFailed: boolean }
  /** new_session only: the CAS errored (not a conflict). */
  | { ok: false; code: 'transition_failed'; roomName: string; cleanupFailed: boolean }
  /** existing_session only: the row is no longer joinable (terminal, or a
   *  concurrent actor moved it somewhere other than our room). */
  | { ok: false; code: 'not_joinable'; roomName: string };

function roomClient(endpoint: LiveKitEndpoint): RoomServiceClientLike {
  return roomServiceClientFor(endpoint) as unknown as RoomServiceClientLike;
}

/**
 * REMOVED — `reapUnownedRoom`. It read (status, recording_egress_id) and then
 * deleted the room in a SECOND await. Between those two awaits a concurrent
 * request could start its egress, win the `recording_egress_id is null` link
 * CAS, win the `created → waiting` CAS and return a grant + LiveKit JWT — and
 * the reap would then delete the winner's room. With LiveKit's default
 * `room.auto_create`, that candidate would join a fresh, EGRESS-FREE room:
 * an unrecorded screening that the "joinable with no egress linked" detection
 * query cannot see, because the row still carries the (now-orphaned) egress
 * id. A read-then-delete pair cannot prove ownership, so `existing_session`
 * mode does not delete at all. The cost is at most one empty room living out
 * its ROOM_EMPTY_TIMEOUT_SEC; the benefit is that "never deletes a live
 * room" is true by construction rather than by timing.
 */

/**
 * Provision the LiveKit room and authoritative egress for a session that is
 * currently in the `created` state, then CAS it to `waiting` with
 * external_call_id set.
 *
 * Callers map the failure codes to their own transport semantics; this
 * function never writes an HTTP response and never throws for an expected
 * provider/CAS failure.
 */
export async function provisionRoomForCreatedSession(
  sessionId: string,
  mode: ProvisionRoomMode,
  deps: ProvisionRoomDeps = {},
): Promise<ProvisionRoomResult> {
  const endpoint = deps.endpoint ?? cloudLiveKitEndpoint();
  requireLiveKitEndpointConfigured(endpoint);

  const roomName = roomNameForSession(sessionId);
  const r1Round = typeof deps.interviewRoundId === 'string' && deps.interviewRoundId.length > 0;
  const r1Endpoint = endpoint.target === 'r1';
  // The R1 exchange marks its own rooms on either SFU; every other caller gets the marker
  // only when an R1 round session meets the R1 endpoint (anything else is refused below).
  const r1Exchange = deps.lane === 'r1';
  const r1Lane = r1Exchange ? r1Round : r1Round && r1Endpoint;
  const metadata = buildMinimalRoomMetadata(
    sessionId,
    roomName,
    r1Lane ? 'r1' : 'cloud',
    deps.meet,
  );
  const rooms = deps.rooms ?? roomClient(endpoint);
  const db = deps.db ?? supabase;
  const startRecording = deps.startRecording ?? startAuthoritativeRecording;

  try {
    // The R1 marker authorizes a worker to run R1, so it must come from the session
    // (an R1 round), never from the endpoint alone. Checked before any provider call.
    // The R1 exchange may use either SFU, but only for an R1 round session.
    if (r1Exchange ? !r1Round : r1LaneMismatch(deps.interviewRoundId, endpoint)) {
      throw new Error(R1_LANE_MISMATCH_ERROR);
    }
    // M034 (invariant 7): a Meet bridge join is the R1 exchange's alone, for an R1 round
    // session, with this session's bridge identity. Anything else is refused the same way,
    // before any provider call, so a bad mirror never reaches a room the worker would read.
    const meetIdentity: unknown = deps.meet?.candidateIdentity;
    if (
      deps.meet !== undefined
      && !(r1Exchange && r1Round && meetBridgeIdentityValid(sessionId, meetIdentity))
    ) {
      throw new Error(R1_LANE_MISMATCH_ERROR);
    }
    try {
      await rooms.createRoom({
        name: roomName,
        emptyTimeout: r1Lane ? R1_ROOM_EMPTY_TIMEOUT_SEC : ROOM_EMPTY_TIMEOUT_SEC,
        maxParticipants: r1Lane ? R1_ROOM_MAX_PARTICIPANTS : ROOM_MAX_PARTICIPANTS,
        metadata,
        ...(r1Lane ? { departureTimeout: R1_ROOM_DEPARTURE_TIMEOUT_SEC } : {}),
      });
    } catch {
      // Room already exists (retry, or a concurrent provisioner) — converge
      // its metadata instead of failing.
      await rooms.updateRoomMetadata(roomName, metadata);
    }

    // R1 records in its worker. It has no LiveKit Egress service, so never
    // construct the Cloud egress client for an R1 room. Cloud retains the
    // existing authoritative-egress gate, including required-egress failures.
    const recording = r1Lane
      ? { kind: 'no_egress' as const }
      : { kind: 'egress' as const, result: await startRecording(roomName, sessionId) };
    if (
      recording.kind === 'egress'
      && recording.result.status === 'started'
      && !recording.result.egressId
    ) {
      throw new Error('authoritative recording returned no identifier');
    }
  } catch (raw) {
    const error = raw instanceof Error ? raw : new Error('LiveKit room provisioning failed');
    if (mode === 'new_session') {
      // A lane mismatch is refused before any provider call, so there is no room of ours
      // to clean up (and no delete should be sent to an endpoint that never saw it).
      if (error.message !== R1_LANE_MISMATCH_ERROR) {
        await rooms.deleteRoom(roomName).catch(() => undefined);
      }
      const term = await transitionSession(sessionId, 'created', 'failed', 'room_create_error');
      return {
        ok: false,
        code: 'provider_failed',
        roomName,
        error,
        terminated: term.ok,
        terminateFailed: !term.ok && !term.conflict,
      };
    }
    // existing_session: leave the row in `created` so the unconsumed invite
    // stays retryable, and leave any room we may have created alone — see the
    // reapUnownedRoom removal note above. It is empty (no token was minted)
    // and expires on its own; a retry converges on the same room.
    return {
      ok: false,
      code: 'provider_failed',
      roomName,
      error,
      terminated: false,
      terminateFailed: false,
    };
  }

  const tr = await transitionSession(sessionId, 'created', 'waiting', undefined, {
    external_call_id: roomName,
  });
  if (tr.ok) return { ok: true, roomName, adopted: false };

  if (mode === 'existing_session') {
    // A concurrent exchange may have won the CAS with the SAME deterministic
    // room. Adopt it — never delete the winner's room, and let the invite CAS
    // downstream decide which request actually joins.
    const { data: current, error: currentError } = await db
      .from('call_sessions')
      .select('status, external_call_id')
      .eq('id', sessionId)
      .single();
    // Not known is not "moved on": the retryable answer, with the row and the invite left as they are.
    if (currentError && !isNoRow(currentError)) {
      logDbError('error', 'room_session_read_failed', currentError);
      return {
        ok: false,
        code: 'provider_failed',
        roomName,
        error: new Error('room_session_read_failed'),
        terminated: false,
        terminateFailed: false,
      };
    }
    if (
      current
      && (current.status === 'waiting' || current.status === 'in_progress')
      && current.external_call_id === roomName
    ) {
      return { ok: true, roomName, adopted: true };
    }
    return { ok: false, code: 'not_joinable', roomName };
  }

  let cleanupFailed = false;
  try {
    await rooms.deleteRoom(roomName);
  } catch {
    cleanupFailed = true;
  }
  return {
    ok: false,
    code: tr.conflict ? 'transition_conflict' : 'transition_failed',
    roomName,
    cleanupFailed,
  };
}
