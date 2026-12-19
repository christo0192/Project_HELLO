/**
 * The production ports of "microphone and camera required" (media.ts): the durable media event rows
 * of a bot (the `recall_event` job rows, read like the participant rows of runtime-store.ts) and the
 * LiveKit push (UpdateParticipant on the session room's Meet bridge participant, attributes only).
 *
 * The LiveKit endpoint is the browser lane's (`browserLiveKitEndpoint`, read per push), the one the
 * Meet exchange provisions the room on. Building the ports performs no I/O and reads no variable.
 * Failures are closed codes (`R1MeetJobError`): never a message, an id or a URL.
 */

import { DataPacket_Kind } from 'livekit-server-sdk';
import type { supabase } from '../../supabase.js';
import {
  browserLiveKitEndpoint,
  roomServiceClientFor,
  type LiveKitEndpoint,
} from '../../livekit-endpoints.js';
import { MEET_BRIDGE_IDENTITY_PATTERN, roomNameForSession } from '../../room-provisioning.js';
import { R1MeetJobError, R1_MEET_DB_ERROR, R1_MEET_QUEUE, R1_MEET_RECALL_MEDIA_EVENTS } from './jobs.js';
import { R1_MEET_MEDIA_END_LINES, r1MeetMediaEventOf, type R1MeetMediaDeps, type R1MeetMediaEventRow, type R1MeetMediaPushAnswer } from './media.js';
import { parseR1MeetInstant } from './ticket.js';
import type { R1LexyScenePacket } from './integrity/scene.js';

type Db = typeof supabase;

/** The participant update the push needs (the SDK's `RoomServiceClient` satisfies it). */
export interface R1MeetMediaRoomClient {
  updateParticipant(room: string, identity: string, options: { attributes: Record<string, string> }): Promise<unknown>;
}

/** The newest rows read per bot: a call has a handful of media events, far fewer than this. */
const MEDIA_EVENT_LIMIT = 500;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export const R1_MEET_MEDIA_PUSH_FAILED = 'r1_meet_media_push_failed';
export const R1_MEET_MEDIA_LIVEKIT_UNCONFIGURED = 'r1_meet_media_livekit_unconfigured';

function isPlainObject(value: unknown): value is Record<string, unknown> {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return false;
  const proto = Object.getPrototypeOf(value) as unknown;
  return proto === Object.prototype || proto === null;
}

/** One row, or null for a row this module cannot read (skipped: a bad row never blocks the others). */
function parseRow(row: unknown): { receiptId: string | null; event: R1MeetMediaEventRow } | null {
  if (!isPlainObject(row)) return null;
  const media = r1MeetMediaEventOf(row.event_type);
  if (media === null) return null;
  const person = isPlainObject(row.participant) ? row.participant : null;
  const id = person === null ? null : person.id;
  const occurredMs = parseR1MeetInstant(row.occurred_at);
  return {
    receiptId: typeof row.receipt_id === 'string' && UUID.test(row.receipt_id) ? row.receipt_id.toLowerCase() : null,
    event: Object.freeze({
      kind: media.kind,
      on: media.on,
      participantId: typeof id === 'number' && Number.isSafeInteger(id) && id >= 0 ? id : null,
      occurredAt: occurredMs === null ? null : new Date(occurredMs).toISOString(),
    }),
  };
}

/** True for LiveKit's "no such room / participant" answers (Twirp `not_found`, HTTP 404). */
function isNotFound(error: unknown): boolean {
  if (typeof error !== 'object' || error === null) return false;
  const { code, status } = error as { code?: unknown; status?: unknown };
  return code === 'not_found' || status === 404;
}

export interface R1MeetMediaPortOptions {
  /** Test seam: the room client for an endpoint (production: the SDK's RoomServiceClient). */
  readonly rooms?: (endpoint: LiveKitEndpoint) => R1MeetMediaRoomClient;
  /** Test seam: the endpoint (production: `browserLiveKitEndpoint()`, read per push). */
  readonly endpoint?: () => LiveKitEndpoint;
}

export function createR1MeetMediaPorts(client: Db, options: R1MeetMediaPortOptions = {}): R1MeetMediaDeps {
  const rooms = options.rooms ?? ((endpoint: LiveKitEndpoint) => roomServiceClientFor(endpoint) as R1MeetMediaRoomClient);
  const endpointOf = options.endpoint ?? browserLiveKitEndpoint;
  return Object.freeze({
    async events(recallBotId: string): Promise<readonly R1MeetMediaEventRow[]> {
      let answer: { data: unknown; error: unknown };
      try {
        answer = await client
          .from('job_queue')
          .select(
            'receipt_id:payload->>receipt_id, event_type:payload->>event_type, '
            + 'occurred_at:payload->>occurred_at, participant:payload->participant',
          )
          .eq('name', R1_MEET_QUEUE)
          .eq('payload->>kind', 'recall_event')
          .eq('payload->>recall_bot_id', recallBotId)
          .in('payload->>event_type', [...R1_MEET_RECALL_MEDIA_EVENTS])
          .order('created_at', { ascending: false })
          .limit(MEDIA_EVENT_LIMIT);
      } catch {
        throw new R1MeetJobError(R1_MEET_DB_ERROR);
      }
      if (answer === null || typeof answer !== 'object' || answer.error || !Array.isArray(answer.data)) {
        throw new R1MeetJobError(R1_MEET_DB_ERROR);
      }
      // A re-driven receipt may have had two jobs: its one event is read once.
      const seen = new Set<string>();
      const rows: R1MeetMediaEventRow[] = [];
      for (const raw of answer.data as unknown[]) {
        const parsed = parseRow(raw);
        if (parsed === null) continue;
        if (parsed.receiptId !== null) {
          if (seen.has(parsed.receiptId)) continue;
          seen.add(parsed.receiptId);
        }
        rows.push(parsed.event);
      }
      return Object.freeze(rows);
    },

    async mediaEndSpoken(sessionId: string): Promise<boolean> {
      let answer: { data: unknown; error: unknown };
      try {
        answer = await client
          .from('transcript_turns')
          .select('turn_index')
          .eq('session_id', sessionId)
          .eq('speaker', 'bot')
          .in('text', [...R1_MEET_MEDIA_END_LINES])
          .limit(1);
      } catch {
        throw new R1MeetJobError(R1_MEET_DB_ERROR);
      }
      if (answer === null || typeof answer !== 'object' || answer.error || !Array.isArray(answer.data)) {
        throw new R1MeetJobError(R1_MEET_DB_ERROR);
      }
      return answer.data.length > 0;
    },

    async push(sessionId: string, attributes: Readonly<Record<string, string>>): Promise<R1MeetMediaPushAnswer> {
      const identity = `meet-${sessionId.toLowerCase().slice(0, 8)}`;
      if (!UUID.test(sessionId) || !MEET_BRIDGE_IDENTITY_PATTERN.test(identity)) {
        throw new R1MeetJobError(R1_MEET_MEDIA_PUSH_FAILED);
      }
      const endpoint = endpointOf();
      if (!endpoint.url || !endpoint.apiKey || !endpoint.apiSecret) {
        throw new R1MeetJobError(R1_MEET_MEDIA_LIVEKIT_UNCONFIGURED);
      }
      try {
        await rooms(endpoint).updateParticipant(roomNameForSession(sessionId.toLowerCase()), identity, {
          attributes: { ...attributes },
        });
        return 'ok';
      } catch (error) {
        if (isNotFound(error)) return 'no_bridge';
        throw new R1MeetJobError(R1_MEET_MEDIA_PUSH_FAILED);
      }
    },
  });
}

// ── Slice 1, "Lexy tells the truth about the camera": the presence relay ─────────────────────────
//
// It stores NOTHING: one reliable server data packet (no sending participant) on topic `r1presence`,
// addressed to the agent identity of the session's room only. The room comes from
// `roomNameForSession(sessionId)` at every relay (never cached from a bind). Agent identities are
// cached per (booking, epoch, room) for 5 s on this machine; a miss lists the room again. SendData
// resolves even when a destination identity has left (it cannot tell us), so the window is short: an
// agent that rejoins under a new identity misses at most 5 s of packets. With no agent known nothing
// is sent (never a broadcast): the packet is dropped and counted.

export const R1_LEXY_PRESENCE_TOPIC = 'r1presence';
/** The vision bundle's scene packets (S3). */
export const R1_LEXY_SCENE_TOPIC = 'r1scene';
export const R1_LEXY_PRESENCE_AGENT_TTL_MS = 5_000;
export const R1_LEXY_PRESENCE_RELAY_TIMEOUT_MS = 2_000;
/** Bounded cache: a machine never holds more than this many (booking, epoch) entries. */
export const R1_LEXY_PRESENCE_CACHE_MAX = 512;

/** The presence the watcher posts (validated by `r1IntegrityPresenceSchema`). */
export interface R1LexyPresence {
  readonly epoch: number;
  readonly seq: number;
  readonly face: 'present' | 'absent' | 'unknown';
  readonly faces: number;
  readonly video: 'on' | 'stalled' | 'unknown';
  readonly why: 'ok' | 'speaker_view' | 'lag' | 'stalled';
  readonly absent_ms: number;
  /**
   * Lexy vision PR 3, only while the booking's face mode is not off: the mode and the watcher's
   * episode and machine (null when not sent). Absent: the packet is exactly slice 1's.
   */
  readonly face_every_time?: {
    readonly face_mode: 'log' | 'say';
    readonly episode: string | null;
    readonly machine: string | null;
  };
  /**
   * Lexy identity speaks (A0, contract 0.4), only while an identity mode is not off and the watcher
   * posted a valid `identity`: the watcher's object (contract 0.1) plus the booking's three `modes`.
   * Absent: the packet is exactly as before.
   */
  readonly identity?: R1LexyPresenceIdentity;
}

/** Contract 0.1's object, as validated by `r1LexyPresenceIdentitySchema`, plus the modes (0.4). */
export interface R1LexyPresenceIdentity {
  readonly v: 1;
  readonly face: 'ok' | 'mismatch' | 'unknown';
  readonly voice: 'ok' | 'mismatch' | 'unknown' | 'enrolling';
  readonly lips: 'ok' | 'still' | 'unknown';
  readonly tmpl: 'off' | 'collecting' | 'locked' | 'late';
  readonly fe: number;
  readonly ve: number;
  readonly le: number;
  readonly vn: number;
  readonly ln: number;
  readonly modes: {
    readonly face: 'off' | 'log' | 'say';
    readonly voice: 'off' | 'log' | 'say';
    readonly lips: 'off' | 'log' | 'say';
  };
}

/** Contract 0.4: the relayed `identity` (with `modes`) is at most this many bytes serialised. */
export const R1_LEXY_PRESENCE_IDENTITY_MAX_BYTES = 220;
/** The voice's `SIGHT_MAX_PACKET_BYTES` (voice-livekit/r1_lexy_sight.py): the whole packet's bound. */
export const R1_LEXY_PRESENCE_PACKET_MAX_BYTES = 512;

/**
 * The relayed `identity`, built key by key (never a spread of what the watcher posted), so the packet
 * keeps a fixed key set whatever the body held.
 */
function identityOfPresence(identity: R1LexyPresenceIdentity): Record<string, unknown> {
  return {
    v: identity.v,
    face: identity.face,
    voice: identity.voice,
    lips: identity.lips,
    tmpl: identity.tmpl,
    fe: identity.fe,
    ve: identity.ve,
    le: identity.le,
    vn: identity.vn,
    ln: identity.ln,
    modes: { face: identity.modes.face, voice: identity.modes.voice, lips: identity.modes.lips },
  };
}

/**
 * The pinned packet: version 1, the presence fields and nothing else (no ids, no times of day). With
 * the face mode on it also carries `face_mode`, `episode` and `machine` (a fixed key set). With an
 * identity mode on and a valid watcher `identity`, it also carries `identity` (contract 0.4).
 */
export function r1LexyPresencePacket(presence: R1LexyPresence): Uint8Array {
  return new TextEncoder().encode(JSON.stringify({
    v: 1,
    kind: 'presence',
    epoch: presence.epoch,
    seq: presence.seq,
    face: presence.face,
    faces: presence.faces,
    video: presence.video,
    why: presence.why,
    absent_ms: presence.absent_ms,
    ...(presence.face_every_time === undefined ? {} : {
      face_mode: presence.face_every_time.face_mode,
      episode: presence.face_every_time.episode,
      machine: presence.face_every_time.machine,
    }),
    ...(presence.identity === undefined ? {} : { identity: identityOfPresence(presence.identity) }),
  }));
}

/** The room service calls the relay makes (the SDK's `RoomServiceClient` satisfies it). */
export interface R1LexyPresenceRoomClient {
  listParticipants(room: string): Promise<unknown[]>;
  sendData(
    room: string,
    data: Uint8Array,
    kind: DataPacket_Kind,
    options: { topic?: string; destinationIdentities?: string[] },
  ): Promise<unknown>;
}

export type R1LexyPresenceRelayOutcome = 'relayed' | 'no_agent' | 'no_room' | 'unconfigured' | 'failed';

export interface R1LexyPresenceRelayDeps {
  readonly now?: () => number;
  readonly endpoint?: () => LiveKitEndpoint;
  readonly rooms?: (endpoint: LiveKitEndpoint) => R1LexyPresenceRoomClient;
  readonly timeoutMs?: number;
}

export interface R1LexyPresenceRelay {
  relay(bookingId: string, sessionId: string, presence: R1LexyPresence): Promise<R1LexyPresenceRelayOutcome>;
  /**
   * The vision bundle (S3): one scene packet on topic `r1scene`, through the same cached agent
   * identities (per booking, epoch and room) and the same rules: to the agent identity only, never a
   * broadcast, nothing sent when no agent is known.
   */
  relayScene(bookingId: string, sessionId: string, packet: R1LexyScenePacket): Promise<R1LexyPresenceRelayOutcome>;
  /** Counts since start (`no_agent` = dropped, never broadcast). */
  readonly counts: Readonly<Record<R1LexyPresenceRelayOutcome, number>>;
  /** The scene packets' counts, kept apart so the presence counts mean what they meant. */
  readonly sceneCounts: Readonly<Record<R1LexyPresenceRelayOutcome, number>>;
}

/** `ParticipantInfo_Kind.AGENT` (number) or its JSON spelling, as the ready relay reads it. */
export function r1LexyAgentIdentities(participants: unknown): string[] {
  if (!Array.isArray(participants)) return [];
  const identities: string[] = [];
  for (const participant of participants) {
    const { kind, identity } = (participant ?? {}) as { kind?: unknown; identity?: unknown };
    if ((kind === 4 || kind === 'AGENT') && typeof identity === 'string' && identity !== '') {
      identities.push(identity);
    }
  }
  return identities;
}

function boundedPresence<T>(work: Promise<T>, ms: number): Promise<T> {
  let timer: NodeJS.Timeout | undefined;
  const timeout = new Promise<never>((_resolve, reject) => {
    timer = setTimeout(() => reject(new Error('r1_presence_relay_timeout')), ms);
    timer.unref();
  });
  return Promise.race([work, timeout]).finally(() => clearTimeout(timer));
}

export function createR1LexyPresenceRelay(deps: R1LexyPresenceRelayDeps = {}): R1LexyPresenceRelay {
  const now = deps.now ?? ((): number => Date.now());
  const endpointOf = deps.endpoint ?? browserLiveKitEndpoint;
  const roomsFor = deps.rooms ?? ((endpoint: LiveKitEndpoint) => roomServiceClientFor(endpoint) as unknown as R1LexyPresenceRoomClient);
  const timeoutMs = deps.timeoutMs ?? R1_LEXY_PRESENCE_RELAY_TIMEOUT_MS;
  const agents = new Map<string, { readonly identities: string[]; readonly at: number }>();
  const counts: Record<R1LexyPresenceRelayOutcome, number> = { relayed: 0, no_agent: 0, no_room: 0, unconfigured: 0, failed: 0 };
  const sceneCounts: Record<R1LexyPresenceRelayOutcome, number> = { relayed: 0, no_agent: 0, no_room: 0, unconfigured: 0, failed: 0 };

  function remember(key: string, identities: string[]): void {
    if (agents.size >= R1_LEXY_PRESENCE_CACHE_MAX && !agents.has(key)) {
      const t = now();
      for (const [k, v] of agents) if (t - v.at >= R1_LEXY_PRESENCE_AGENT_TTL_MS) agents.delete(k);
      if (agents.size >= R1_LEXY_PRESENCE_CACHE_MAX) {
        const oldest = agents.keys().next();
        if (!oldest.done) agents.delete(oldest.value);
      }
    }
    agents.set(key, { identities, at: now() });
  }

  async function relayOnce(bookingId: string, sessionId: string, presence: R1LexyPresence): Promise<R1LexyPresenceRelayOutcome> {
    return sendOnce(bookingId, sessionId, presence.epoch, R1_LEXY_PRESENCE_TOPIC, r1LexyPresencePacket(presence));
  }

  async function sendOnce(
    bookingId: string,
    sessionId: string,
    epoch: number,
    topic: string,
    data: Uint8Array,
  ): Promise<R1LexyPresenceRelayOutcome> {
    const endpoint = endpointOf();
    if (!endpoint.url || !endpoint.apiKey || !endpoint.apiSecret) return 'unconfigured';
    const rooms = roomsFor(endpoint);
    const roomName = roomNameForSession(sessionId.toLowerCase());
    // The room is in the key: a replaced session never gets packets addressed to the old agent.
    const key = `${bookingId}:${epoch}:${roomName}`;
    const cached = agents.get(key);
    let identities: string[];
    if (cached !== undefined && now() - cached.at < R1_LEXY_PRESENCE_AGENT_TTL_MS) {
      identities = cached.identities;
    } else {
      try {
        identities = r1LexyAgentIdentities(await boundedPresence(rooms.listParticipants(roomName), timeoutMs));
      } catch (error) {
        return isNotFound(error) ? 'no_room' : 'failed';
      }
      // Only a found agent is cached: a room without one is listed again at the next post.
      if (identities.length > 0) remember(key, identities);
      else agents.delete(key);
    }
    if (identities.length === 0) return 'no_agent';
    try {
      await boundedPresence(
        rooms.sendData(roomName, data, DataPacket_Kind.RELIABLE, {
          topic,
          destinationIdentities: identities,
        }),
        timeoutMs,
      );
      return 'relayed';
    } catch (error) {
      // The agent may have left (a new worker): list the room again next time.
      agents.delete(key);
      return isNotFound(error) ? 'no_room' : 'failed';
    }
  }

  return Object.freeze({
    async relay(bookingId: string, sessionId: string, presence: R1LexyPresence): Promise<R1LexyPresenceRelayOutcome> {
      let outcome: R1LexyPresenceRelayOutcome;
      try {
        outcome = await relayOnce(bookingId, sessionId, presence);
      } catch {
        outcome = 'failed'; // e.g. the room client cannot be built: dropped and counted, never a 5xx
      }
      counts[outcome] += 1;
      return outcome;
    },
    async relayScene(bookingId: string, sessionId: string, packet: R1LexyScenePacket): Promise<R1LexyPresenceRelayOutcome> {
      let outcome: R1LexyPresenceRelayOutcome;
      try {
        outcome = await sendOnce(bookingId, sessionId, packet.epoch, R1_LEXY_SCENE_TOPIC, new TextEncoder().encode(JSON.stringify(packet)));
      } catch {
        outcome = 'failed';
      }
      sceneCounts[outcome] += 1;
      return outcome;
    },
    counts,
    sceneCounts,
  });
}
