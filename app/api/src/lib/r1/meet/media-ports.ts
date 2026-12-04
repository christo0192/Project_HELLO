/**
 * The production ports of "microphone and camera required" (media.ts): the durable media event rows
 * of a bot (the `recall_event` job rows, read like the participant rows of runtime-store.ts) and the
 * LiveKit push (UpdateParticipant on the session room's Meet bridge participant, attributes only).
 *
 * The LiveKit endpoint is the browser lane's (`browserLiveKitEndpoint`, read per push), the one the
 * Meet exchange provisions the room on. Building the ports performs no I/O and reads no variable.
 * Failures are closed codes (`R1MeetJobError`): never a message, an id or a URL.
 */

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
