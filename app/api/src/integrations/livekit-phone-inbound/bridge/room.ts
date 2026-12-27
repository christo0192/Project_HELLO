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
 * empty before our bot was sent, or if it is empty now. After a hang-up before a first word it also goes when
 * only bots are left in it, whichever process or machine gave the bridge: the stored attempt names the room.
 *
 * ── THE LONGEST A CALLER SITS ALONE ───────────────────────────────────
 * The bot dies after the hand-over, before or after its first word: the caller hears nothing until the room
 * goes, which ends the bridge. Nobody waits for the lease. Counted from the moment LiveKit shows the bot gone
 * (a killed process stays in the room until LiveKit notices):
 *   - the process that gave the bridge looks every 5 s, and every second once the caller is alone: at most
 *     5 + 15 + 1 = 21 s, then the recorded message;
 *   - if that process is gone too, the look at all rooms every 60 s needs two looks: at most 120 s. The caller
 *     then hears the message only if the bot had not begun; after a first word the call just ends.
 * Not found by either: a bot that is in the room and silent, and a database that cannot say whose room it is.
 * Those end with the bridge's own limit of 1800 s, or with the caller hanging up.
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

/** Who may be in a room that is taken away. `bots`: our bots and the recorder, no caller and no other person. */
export type MayHold = 'anybody' | 'bots' | 'nobody';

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
/** The room and who is in it. Making one took 0.90 to 1.33 s from Singapore (18 rooms, 27 Dec 2026). */
export const ROOM_WAIT_MS = 2_500;
export const DISPATCH_WAIT_MS = 1_000;
export const LIST_WAIT_MS = 1_000;
export const DELETE_WAIT_MS = 3_000;
export const JOIN_POLL_MS = 100;
/** A caller alone for this long has lost the bot, or was left behind by it. */
export const ALONE_MS = 15_000;
/** After a hang-up the caller's leg may still be in the room for a moment. */
const LEAVING_LOOKS = 4;
const LEAVING_LOOK_MS = 2_500;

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

  /** Who is alone in a room of ours, and since when, by session. */
  const lone = new Map<string, { readonly who: 'caller' | 'bot'; readonly since: number }>();
  /** Who is seen alone and for how many milliseconds; null when there is company, or nobody. */
  function aloneIn(sessionId: string, inside: ReadonlyArray<PhoneRoomParticipantLike>): { who: 'caller' | 'bot'; ms: number } | null {
    const people = inside.filter((p) => !isRecorder(p));
    const callers = people.filter(isSip).length;
    const who = people.length > 0 && people.every(isAgent) ? 'bot' : callers === 1 && people.length === 1 ? 'caller' : null;
    if (who === null) {
      lone.delete(sessionId);
      return null;
    }
    const before = lone.get(sessionId);
    const since = before?.who === who ? before.since : Date.now();
    lone.set(sessionId, { who, since });
    return { who, ms: Date.now() - since };
  }

  /**
   * One look at the room of a call that was bridged and is not over.
   *   gone     the room was taken away: its caller was alone for 15 seconds, or our bot was and they never talked
   *            (the caller hung up, and another machine heard of it);
   *   alone    the caller is alone, not for that long yet;
   *   company  a bot is there;
   *   unsure   nobody can say, or the room could not be deleted: look again.
   * A caller is only sent to a bot, so a caller who is alone has lost it. The newest attempt must still be an
   * inbound one: on an outbound call the person may come first. When that call is over already, its bot was
   * not lost but left the caller behind: `onLost` is not told.
   */
  async function lookAt(sessionId: string, onLost: () => void): Promise<'gone' | 'alone' | 'company' | 'unsure'> {
    const inside = await list(`phone-${sessionId}`);
    if (inside === null || inside.length === 0) return 'unsure';
    const alone = aloneIn(sessionId, inside);
    if (alone === null) return 'company';
    if (alone.ms < ALONE_MS) return alone.who === 'caller' ? 'alone' : 'company';
    const read = await within(() => d.calls.orphanRead([sessionId]), LIST_WAIT_MS * 2);
    const row = read.state === 'ok' ? read.value.find((r) => r.sessionId === sessionId) : undefined;
    if (!row?.found || row.kind !== 'inbound') return 'unsure';
    if (alone.who === 'bot') {
      if (row.state !== 'abandoned') return 'company';
    } else if (row.state !== null && LIVE_STATES.has(row.state)) {
      d.note('phone_inbound_bot_lost');
      onLost();
    }
    if (!await deleteRoom(`phone-${sessionId}`)) return 'unsure';
    lone.delete(sessionId);
    return 'gone';
  }

  async function deleteRoom(roomName: string): Promise<boolean> {
    if (sessionOfRoom(roomName) === null) return false;
    const gone = await within(async () => {
      try {
        await d.admin.deleteRoom(roomName);
      } catch (error) {
        if (!isMissing(error)) throw error;
      }
    }, DELETE_WAIT_MS);
    if (gone.state !== 'ok') d.note('phone_inbound_room_delete_failed');
    return gone.state === 'ok';
  }

  /**
   * The same room serves the person's next call. When some time passed since the attempt ended, the
   * room goes only if the newest attempt is an inbound one that is over, and nobody is in it but who
   * `mayHold` allows. No answer: the room stays (it closes by itself when it is empty).
   * `bots` waits a few seconds for the caller's leg to leave.
   */
  async function deleteRoomIfOver(roomName: string, mayHold: MayHold): Promise<void> {
    const sessionId = sessionOfRoom(roomName);
    if (sessionId === null) return;
    for (let look = 1; ; look += 1) {
      const inside = mayHold === 'anybody' ? [] : await list(roomName);
      if (inside?.length === 0 || (mayHold === 'bots' && inside?.every((p) => isAgent(p) || isRecorder(p)))) {
        // Asked last, right before the delete: the same person may have rung again while the room was read.
        const read = await within(() => d.calls.orphanRead([sessionId]), LIST_WAIT_MS * 2);
        const row = read.state === 'ok' ? read.value.find((r) => r.sessionId === sessionId) : undefined;
        if (!row?.found || row.kind !== 'inbound' || row.state === null || LIVE_STATES.has(row.state)) return;
        await deleteRoom(roomName);
        return;
      }
      const leaving = inside === null || inside.every((p) => isAgent(p) || isRecorder(p) || isSip(p));
      if (mayHold !== 'bots' || !leaving || look === LEAVING_LOOKS) return;
      await sleep(LEAVING_LOOK_MS);
    }
  }

  /**
   * One pass over all rooms, for a caller's leg that was left behind (the bot is gone, or somebody else made
   * the room). Deletes only the room of an inbound call whose caller is alone in it: with a bot there the call
   * may still be closing. The call ended more than 15 seconds ago, or it is live and the caller was alone at
   * the last look too. A room with nothing but our bot goes too, 15 seconds after an inbound call that ended
   * before a word: it would keep the inbound server awake. Any other caller leg without a live attempt is
   * only counted in the log: it may be outbound's. Unsure means keep.
   */
  async function sweepLeftLegs(): Promise<void> {
    const rooms = await within(() => d.admin.listRooms(), DELETE_WAIT_MS);
    if (rooms.state !== 'ok') return d.note('phone_inbound_orphan_list_failed');
    const withCaller: string[] = [];
    const onlyBots: string[] = [];
    const alone = new Map<string, number>();
    const there = new Set(rooms.value.map((r) => sessionOfRoom(r.name)));
    for (const sessionId of lone.keys()) if (!there.has(sessionId)) lone.delete(sessionId);
    for (const room of rooms.value) {
      const sessionId = sessionOfRoom(room.name);
      if (sessionId === null || !(Date.now() - room.createdAtMs > 60_000) || room.participants < 1) continue;
      const inside = await list(room.name);
      if (inside === null) continue;
      const lonely = aloneIn(sessionId, inside);
      if (lonely?.who === 'bot') onlyBots.push(sessionId);
      if (!inside.some(isSip)) continue;
      withCaller.push(sessionId);
      if (lonely?.who === 'caller') alone.set(sessionId, lonely.ms);
    }
    if (withCaller.length + onlyBots.length === 0) return;
    const read = await within(() => d.calls.orphanRead([...withCaller, ...onlyBots]), DELETE_WAIT_MS);
    if (read.state !== 'ok') return d.note('phone_inbound_orphan_read_failed');
    for (const sessionId of onlyBots) {
      const row = read.value.find((r) => r.sessionId === sessionId);
      if (!row?.found || row.kind !== 'inbound' || row.state !== 'abandoned' || row.endedAt === null) continue;
      if (!(Date.now() - Date.parse(row.endedAt) > ALONE_MS)) continue;
      d.note('phone_inbound_orphan_room_deleted');
      await deleteRoom(`phone-${sessionId}`);
    }
    for (const sessionId of withCaller) {
      const row = read.value.find((r) => r.sessionId === sessionId);
      if (row?.found && row.state !== null && LIVE_STATES.has(row.state)) {
        if (row.kind !== 'inbound' || (alone.get(sessionId) ?? 0) < ALONE_MS) continue;
        d.note('phone_inbound_bot_lost');
        lone.delete(sessionId);
        await deleteRoom(`phone-${sessionId}`);
        continue;
      }
      const endedAt = row?.endedAt == null ? Number.NaN : Date.parse(row.endedAt);
      if (alone.has(sessionId) && row?.found && row.kind === 'inbound' && row.state !== null && Date.now() - endedAt > ALONE_MS) {
        d.note('phone_inbound_orphan_room_deleted');
        await deleteRoom(`phone-${sessionId}`);
      } else {
        d.note('phone_inbound_orphan_sip_leg');
      }
    }
  }

  return { prepare, dispatch, waitForBot, deleteRoom, deleteRoomIfOver, lookAt, sweepLeftLegs };
}

export type InboundRooms = ReturnType<typeof createInboundRooms>;
