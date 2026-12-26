/**
 * livekit-phone-inbound/bridge/room.ts: the session, the room, the bot in it, and taking the room away.
 *
 * Works on ids only. The caller's number stays in the call-back route and in SQL.
 *
 * The room is the session's own phone room, as for an outbound call, so a caller whose call dropped comes back
 * to the same conversation. It holds two participants: the bot and the caller. The caller is only sent into
 * it once a NEW bot is there and a place is free; otherwise they would hear silence.
 *
 * ── NOBODY IS THROWN OUT ──────────────────────────────────────────────
 * A room is never taken away because somebody is in it. When it is occupied the caller hears the recorded
 * message and the room stays. After a call that did not reach the bot the room goes only if it was seen
 * empty before our bot was sent, or if it is empty now.
 *
 * ── THE LONGEST A CALLER SITS ALONE ───────────────────────────────────
 * The bot dies right after the hand-over: the caller hears nothing until they hang up, or until the room goes.
 *   - it had not said a word to the API: 60 s lease from the admission + 30 s until the lease is collected
 *     + 15 s rule of the look at the rooms + 60 s until the next look = 165 s after the call was admitted;
 *   - it had reported the caller and died then: 240 s lease from its last heartbeat (PHONE_LEASE_SECONDS)
 *     + 120 s grace of an answered call + the same 30 + 15 + 60 s = 465 s after that heartbeat.
 * With the default settings, the database answering, and an API process running. Above all of it stands the
 * bridge's own time limit of 1800 s.
 *
 * Every wait has an end and nothing here rejects.
 */
import {
  buildPhoneDispatchMetadata,
  PHONE_ROOM_MAX_PARTICIPANTS,
  provisionPhoneRoom,
  type PhoneAgentDispatchClientLike,
  type PhoneRoomParticipantLike,
  type PhoneRoomServiceClientLike,
} from '../../livekit-phone-dial/index.js';
import { readAgentNameAttribute } from '../../livekit-phone-dial/dial.js';
import { sleep, within } from './within.js';

/** The reasons of `end_phone_inbound_attempt_unbridged` that this side gives. */
export type UnbridgedReason =
  | 'caller_left' | 'deadline' | 'barrier' | 'room_error' | 'session_error' | 'dial_failed' | 'replay' | 'worker_no_join';

/** `occupied`: somebody is in the room. The database knows only `room_error` for it. */
export type NotBridged = UnbridgedReason | 'occupied';

export interface AdmittedCall {
  readonly callUuid: string;
  readonly attemptId: string;
  readonly epoch: number;
  readonly engagementId: string;
  readonly candidateId: string;
  readonly roleId: string | null;
  readonly existingSessionId: string | null;
}

export interface OrphanRow {
  readonly sessionId: string;
  readonly found: boolean;
  readonly kind: string | null;
  readonly state: string | null;
  readonly endedAt: string | null;
}

export interface ListedRoom {
  readonly name: string;
  readonly createdAtMs: number;
  readonly participants: number;
}

export interface InboundRoomDeps {
  readonly sessions: {
    ensureSession(input: {
      engagementId: string; candidateId: string; roleId: string | null; existingSessionId: string | null;
    }): Promise<string | null>;
  };
  readonly calls: {
    /** False when the attempt is over (a retry of the same request won, or the caller left). */
    setSession(callUuid: string, sessionId: string): Promise<boolean>;
    orphanRead(sessionIds: readonly string[]): Promise<readonly OrphanRow[]>;
  };
  readonly rooms: PhoneRoomServiceClientLike;
  readonly dispatch: PhoneAgentDispatchClientLike;
  readonly admin: { listRooms(): Promise<readonly ListedRoom[]>; deleteRoom(name: string): Promise<void> };
  readonly agentName: string;
  readonly step: (name: string, ms: number) => void;
  readonly note: (code: string) => void;
}

export interface PreparedRoom {
  readonly sessionId: string;
  readonly roomName: string;
  readonly agentsBefore: ReadonlySet<string>;
  /** Seen empty before our bot was sent, and no caller seen in it since: whoever is in it is ours. */
  ours: boolean;
}

export const SESSION_WAIT_MS = 1_500;
export const ROOM_WAIT_MS = 1_000;
export const DISPATCH_WAIT_MS = 1_000;
export const LIST_WAIT_MS = 1_000;
export const DELETE_WAIT_MS = 3_000;
export const JOIN_POLL_MS = 100;

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const PHONE_ROOM_RE = /^phone-([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})$/;
const LIVE_STATES: ReadonlySet<string> = new Set(['admitted', 'ringing', 'answered_unclassified', 'human', 'machine']);
const isAgent = (p: PhoneRoomParticipantLike): boolean => p.kind === 4 || p.kind === 'AGENT';
const isSip = (p: PhoneRoomParticipantLike): boolean => p.kind === 3 || p.kind === 'SIP';
const isRecorder = (p: PhoneRoomParticipantLike): boolean => p.kind === 2 || p.kind === 'EGRESS';

export const sessionOfRoom = (roomName: string): string | null => PHONE_ROOM_RE.exec(roomName)?.[1] ?? null;

const isMissing = (error: unknown): boolean => {
  const e = error as { code?: unknown; status?: unknown } | null;
  return e?.code === 'not_found' || e?.status === 404;
};

export function createInboundRooms(d: InboundRoomDeps) {
  async function list(roomName: string): Promise<ReadonlyArray<PhoneRoomParticipantLike> | null> {
    const read = await within(async () => {
      try {
        return await d.rooms.listParticipants!(roomName);
      } catch (error) {
        if (isMissing(error)) return [];
        throw error;
      }
    }, LIST_WAIT_MS);
    return read.state === 'ok' && Array.isArray(read.value) ? read.value : null;
  }

  /**
   * Session, session on the call row, room, who is in it. `stopped` is asked between the steps: once the
   * call is over nothing more is made. `work` settles when the last request that was sent has settled, so
   * that a room made late can still be taken away.
   */
  function prepare(call: AdmittedCall, stopped: () => boolean): {
    readonly result: Promise<PreparedRoom | NotBridged>; readonly work: Promise<unknown>;
  } {
    const sent: Array<Promise<unknown>> = [];
    const track = <T>(run: () => Promise<T>) => (): Promise<T> => {
      const p = run();
      sent.push(p.catch(() => undefined));
      return p;
    };
    const run = async (): Promise<PreparedRoom | NotBridged> => {
      const start = Date.now();
      const session = await within(track(() => d.sessions.ensureSession({
        engagementId: call.engagementId, candidateId: call.candidateId, roleId: call.roleId,
        existingSessionId: call.existingSessionId,
      })), SESSION_WAIT_MS);
      if (session.state !== 'ok' || session.value === null || !UUID_RE.test(session.value)) return 'session_error';
      const sessionId = session.value;
      if (stopped()) return 'caller_left';
      const bound = await within(track(() => d.calls.setSession(call.callUuid, sessionId)),
        SESSION_WAIT_MS - (Date.now() - start));
      d.step('session', Date.now() - start);
      if (bound.state !== 'ok') return 'session_error';
      if (!bound.value) return 'replay';
      if (stopped()) return 'caller_left';

      const roomStart = Date.now();
      const room = await within(track(() => provisionPhoneRoom(
        { sessionId, attemptId: call.attemptId, epoch: call.epoch, agentName: '' }, { rooms: d.rooms })), ROOM_WAIT_MS);
      if (room.state !== 'ok' || (room.value.status !== 'created' && room.value.status !== 'adopted')) return 'room_error';
      const roomName = room.value.roomName;
      // Who was there before: a bot left from an earlier leg must not count as the one about to come.
      const before = (await list(roomName)) ?? (stopped() ? null : await list(roomName));
      d.step('room', Date.now() - roomStart);
      if (before === null) return 'room_error';
      if (before.length >= PHONE_ROOM_MAX_PARTICIPANTS || before.some(isSip)) return 'occupied';
      return { sessionId, roomName, agentsBefore: new Set(before.map((p) => p.identity ?? '')), ours: before.length === 0 };
    };
    const result = run().catch(() => 'room_error' as const);
    return { result, work: result.then(() => Promise.all(sent)) };
  }

  /** Sends the bot. `work` settles with the request itself: one that arrives late makes the room again. */
  function dispatch(call: AdmittedCall, room: PreparedRoom): { readonly result: Promise<boolean>; readonly work: Promise<unknown> } {
    const start = Date.now();
    const request = (async () => d.dispatch.createDispatch(room.roomName, d.agentName, {
      metadata: buildPhoneDispatchMetadata(room.sessionId, call.attemptId, call.epoch),
    }))();
    return {
      result: within(() => request, DISPATCH_WAIT_MS).then((sent) => {
        d.step('dispatch', Date.now() - start);
        return sent.state === 'ok';
      }),
      work: request.catch(() => undefined),
    };
  }

  /** `joined`: a new bot of ours is in the room and the caller has a place. `occupied`: it is, and they have not. */
  async function waitForBot(
    room: PreparedRoom, untilMs: number, stopped: () => boolean,
  ): Promise<'joined' | 'barrier' | 'room_error' | 'occupied'> {
    const start = Date.now();
    let seen = false;
    let noPlace = false;
    for (;;) {
      const now = await list(room.roomName);
      if (now !== null) {
        seen = true;
        const joined = now.some((p) => isAgent(p) && typeof p.identity === 'string' && !room.agentsBefore.has(p.identity)
          && [undefined, d.agentName].includes(readAgentNameAttribute(p.attributes)));
        if (now.some(isSip)) room.ours = false;
        noPlace = joined && now.length >= PHONE_ROOM_MAX_PARTICIPANTS;
        if (joined && !noPlace) {
          d.step('join', Date.now() - start);
          return 'joined';
        }
      }
      const left = untilMs - Date.now();
      if (left <= 0 || stopped()) return noPlace ? 'occupied' : seen ? 'barrier' : 'room_error';
      await sleep(Math.min(JOIN_POLL_MS, left));
    }
  }

  async function deleteRoom(roomName: string): Promise<void> {
    if (sessionOfRoom(roomName) === null) return;
    const gone = await within(async () => {
      try {
        await d.admin.deleteRoom(roomName);
      } catch (error) {
        if (!isMissing(error)) throw error;
      }
    }, DELETE_WAIT_MS);
    if (gone.state !== 'ok') d.note('phone_inbound_room_delete_failed');
  }

  /**
   * The same room serves the person's next call. When some time passed since the attempt ended, the
   * room goes only if the newest attempt is an inbound one that is over; and if we do not know that whoever
   * is in it is ours, only when it is empty. No answer: the room stays (it closes by itself when it is empty).
   */
  async function deleteRoomIfOver(roomName: string, ours: boolean): Promise<void> {
    const sessionId = sessionOfRoom(roomName);
    if (sessionId === null) return;
    const read = await within(() => d.calls.orphanRead([sessionId]), LIST_WAIT_MS * 2);
    const row = read.state === 'ok' ? read.value.find((r) => r.sessionId === sessionId) : undefined;
    if (row === undefined || !row.found || row.kind !== 'inbound' || row.state === null || LIVE_STATES.has(row.state)) return;
    if (!ours && (await list(roomName))?.length !== 0) return;
    await deleteRoom(roomName);
  }

  /**
   * One pass over all rooms, for a caller's leg that was left behind (the bot is gone, or somebody else made
   * the room). Deletes only the room of an inbound call that ended more than 15 seconds ago, and only when
   * that caller is alone in it: with a bot there the call may still be closing. Any other caller leg without
   * a live attempt is only counted in the log: it may be outbound's. Unsure means keep.
   */
  async function sweepLeftLegs(): Promise<void> {
    const rooms = await within(() => d.admin.listRooms(), DELETE_WAIT_MS);
    if (rooms.state !== 'ok') return d.note('phone_inbound_orphan_list_failed');
    const withCaller: string[] = [];
    const alone = new Set<string>();
    for (const room of rooms.value) {
      const sessionId = sessionOfRoom(room.name);
      if (sessionId === null || !(Date.now() - room.createdAtMs > 60_000) || room.participants < 1) continue;
      const inside = (await list(room.name))?.filter((p) => !isRecorder(p)) ?? [];
      if (!inside.some(isSip)) continue;
      withCaller.push(sessionId);
      if (inside.length === 1) alone.add(sessionId);
    }
    if (withCaller.length === 0) return;
    const read = await within(() => d.calls.orphanRead(withCaller), DELETE_WAIT_MS);
    if (read.state !== 'ok') return d.note('phone_inbound_orphan_read_failed');
    for (const sessionId of withCaller) {
      const row = read.value.find((r) => r.sessionId === sessionId);
      if (row?.found && row.state !== null && LIVE_STATES.has(row.state)) continue;
      const endedAt = row?.endedAt == null ? Number.NaN : Date.parse(row.endedAt);
      if (alone.has(sessionId) && row?.found && row.kind === 'inbound' && row.state !== null && Date.now() - endedAt > 15_000) {
        d.note('phone_inbound_orphan_room_deleted');
        await deleteRoom(`phone-${sessionId}`);
      } else {
        d.note('phone_inbound_orphan_sip_leg');
      }
    }
  }

  return { prepare, dispatch, waitForBot, deleteRoom, deleteRoomIfOver, sweepLeftLegs };
}

export type InboundRooms = ReturnType<typeof createInboundRooms>;
