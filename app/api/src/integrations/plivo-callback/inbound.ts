/**
 * plivo-callback/inbound.ts: what happens to a call to our line while inbound calls are on.
 *
 * ── THE ORDER ─────────────────────────────────────────────────────────
 *   1. A gate in memory. Any "no" is today's path: no server is woken, nothing extra is asked.
 *   2. Two questions at once: the inbound server is claimed and started, and the database decides.
 *   3. "bot": session and room are made while the server wakes. The bot is sent only after the server
 *      says "registered" for this call: a dispatch does not wait for a worker that comes later.
 *   4. The caller is sent into the room only when the bot is in it.
 *
 * ── THE PROMISES ──────────────────────────────────────────────────────
 * The caller always gets an answer by the deadline: the bot, or the recorded message. Nothing rejects, no
 * wait is without an end (this process also dials), and what is left to do after the reply runs beside it.
 * A call that does not reach the bot is put back: the attempt is ended in the database, its room is deleted
 * unless somebody who is not ours is in it, and the server is given back once both questions have been
 * answered, never before. At most 20 calls are worked on at once; the next one gets today's path.
 *
 * ── THE SAME REQUEST AGAIN ────────────────────────────────────────────
 * It repeats the first answer or does nothing; it never ends a call. While the first is being worked on here,
 * the second gets that one's answer. This process may have been started a moment ago, or the first request
 * may be at another machine, so what is remembered here does not decide: when the database does not say that
 * THIS request opened the attempt, no attempt is ended until the caller hangs up. The server is given back at
 * once, unless it was with this call already when the request came: this request cannot have woken it that fast.
 *
 * ── RINGING FIRST (PHONE_INBOUND_EARLY_RING) ──────────────────────────
 * Once the database has said "bot", the caller gets a ringing tone and Plivo then asks /inbound-go. The way to
 * the bot, its deadline and what is put back are the same; only its answer is given there (`goOn`). It is kept
 * until the call is over, so either request may come again. Everybody else is answered at once, as before.
 *
 * Log lines are fixed codes and milliseconds. The number and its digest are only passed on.
 */
import { createHash } from 'node:crypto';
import type { AdmittedCall, InboundRooms, MayHold, NotBridged, PreparedRoom, UnbridgedReason } from '../livekit-phone-inbound/bridge/room.js';
import { sleep, within } from '../livekit-phone-inbound/bridge/within.js';
import type { PhoneInboundServer } from '../livekit-phone-inbound/server/index.js';
import type { PhoneInboundConfig } from './config.js';
import { createRecent } from './recent.js';
import { ANSWER_GIVE_UP_MS, type InboundCallStore, type InboundRoute } from './inbound-store.js';
import type { CallbackGreeting } from './stores.js';

export type InboundAnswer =
  /** The gate said no: today's path, exactly. */
  | { readonly kind: 'today' }
  /** The question failed or was too slow: today's question, with a short limit. */
  | { readonly kind: 'today_bounded' }
  | { readonly kind: 'greeting'; readonly greeting: CallbackGreeting }
  | { readonly kind: 'invalid' }
  | { readonly kind: 'unknown_clips' }
  | { readonly kind: 'bridge'; readonly sessionId: string; readonly attemptId: string }
  /** Only when it was asked for: the caller hears ringing, and `goOn` has the answer. */
  | { readonly kind: 'ring' };

export interface InboundAnswerInput {
  readonly callUuid: string;
  /** `+91` and ten digits, or null. */
  readonly from: string | null;
  readonly to: string | null;
  readonly now: Date;
  /** `Date.now()` when the request came in: the deadline counts from there. */
  readonly startedAt: number;
  readonly config: PhoneInboundConfig;
  /** Both clips for unknown callers can be played right now. */
  readonly clipsUsable: boolean;
  /** A retry of a call whose question was asked before: it gets that answer, however busy we are. */
  readonly askedBefore?: boolean;
  /** A caller for the bot may be answered with ringing first. */
  readonly ring?: boolean;
}

export interface InboundCalls {
  answer(i: InboundAnswerInput): Promise<InboundAnswer>;
  /** After the ringing: the answer, by the deadline of the first request. A call not known here gets the message. */
  goOn(callUuid: string): Promise<InboundAnswer>;
  /** The bridge is over. `fallback`: they never talked, so the recorded message follows. */
  dialResult(callUuid: string): Promise<'answered' | 'fallback' | 'goodbye'>;
  /** `saidToday`: this process answered the call with today's path, so there is nothing to put back. */
  hungUp(callUuid: string, saidToday?: boolean): void;
  /** Resolves when nothing is running after a reply any more. */
  idle(): Promise<void>;
}

export interface InboundCallsDeps {
  readonly server: PhoneInboundServer;
  readonly store: InboundCallStore;
  readonly rooms: InboundRooms;
  readonly note: (code: string) => void;
  readonly step: (name: string, ms: number) => void;
}

export const SQL_WAIT_MS = 2_000;
export const TODAY_WAIT_MS = 1_000;
export const DIAL_RESULT_WAIT_MS = 2_000;
export const MAX_AT_ONCE = 20;
/** How often the room of a bridged call is looked at; while the caller is alone in it; and for how long at most. */
const LOOK_MS = 5_000;
const LOOK_ALONE_MS = 1_000;
/** The bridge's own limit is 30 minutes. */
const LOOK_UNTIL_MS = 31 * 60_000;
/** A "registered" older than this is read again before the dispatch: the caller may have hung up since. */
const REGISTERED_FRESH_MS = 250;
const RECHECK_MS = 300;
/** The database usually answers sooner. If not, the server is asked whether it is with this call already. */
const THERE_AFTER_MS = 300;
export const THERE_WAIT_MS = 250;
/** Up to here the end of an attempt and the delete of its room count as one act. */
const SAME_ACT_MS = 500;

/** The one digest of a caller: lower-case hex SHA-256 of `+91` and ten digits, as SQL makes it. */
export const callerDigest = (from: string): string => createHash('sha256').update(from, 'utf8').digest('hex');

/** 09:00 to 21:00 in India. SQL decides again; this only keeps the server asleep outside. */
export function inCallingHours(now: Date): boolean {
  const minute = Math.floor((now.getTime() + 330 * 60_000) / 60_000) % 1_440;
  return minute >= 540 && minute < 1_260;
}

/** `ask`: put the question to the database. `wake`: claim and start the server too. */
export function inboundGate(
  i: Pick<InboundAnswerInput, 'from' | 'now' | 'config' | 'clipsUsable'>, server: PhoneInboundServer,
): { readonly ask: boolean; readonly wake: boolean; readonly digests: readonly string[] } {
  const no = { ask: false, wake: false, digests: [] };
  if (!i.config.on || !server.configured || !inCallingHours(i.now)) return no;
  const mobile = i.from !== null && /^\+91[6-9][0-9]{9}$/.test(i.from);
  if (i.config.audience === 'all') {
    return { ask: mobile || (i.config.unknownClips && i.clipsUsable), wake: mobile, digests: [] };
  }
  const digests = [...new Set([...server.pilotDigests(), ...i.config.allowDigests])];
  const listed = mobile && digests.includes(callerDigest(i.from!));
  return listed ? { ask: true, wake: true, digests } : no;
}

/** Runs one last question with a limit; null when it failed or was too slow. */
export async function withLimit<T>(work: () => Promise<T>, ms = TODAY_WAIT_MS): Promise<{ readonly value: T } | null> {
  const r = await within(work, ms);
  return r.state === 'ok' ? { value: r.value } : null;
}

/** The way to the bot has ended; what was sent; the room, once our bot was sent into it. */
interface Over { is: boolean; sent?: Promise<unknown>; room?: PreparedRoom }

/** What a call is while this process answers it. `reply`: what the same request gets if it comes again. */
interface Answering { left: boolean; stop?: () => void; counted?: boolean; reply?: Promise<InboundAnswer>; ring?: () => void }

/** Who is in the room is not known here: it goes only when it is empty. */
const notKnown = (): MayHold => 'nobody';
/** After a bridge: they never talked, and a caller is only sent to a room that holds nobody but our bot. */
const justEnded = (status: string): MayHold => (status === 'ended' ? 'anybody' : 'nobody');

export function createInboundCalls(d: InboundCallsDeps): InboundCalls {
  const running = new Set<Promise<unknown>>();
  /** The calls this process is answering right now, and how to stop one. */
  const answering = new Map<string, Answering>();
  /** Hang-ups of the last minute, for one that comes before the database has said what the call is. */
  const left = createRecent<true>(60_000);
  /** Calls this process sent into a room that held nobody but our bot. */
  const sentIn = createRecent<true>(3_600_000);
  /** What follows the ringing, for the calls that hear it. */
  const afterRing = createRecent<Promise<InboundAnswer>>(120_000);
  let workedOn = 0;
  /** Calls whose bot was lost after the hand-over: they hear the message, also after a first word. `keys` = and its keys count. */
  const lostBot = createRecent<'lost' | 'keys'>(3_600_000);
  /** Bridged by this process and not known to be over. The looks run only while there is one. */
  const open = new Map<string, { readonly sessionId: string; readonly attemptId: string; readonly until: number; next: number }>();
  let looks: ReturnType<typeof setInterval> | undefined;
  let looking = false;

  function over(callUuid: string): void {
    open.delete(callUuid);
    // While the answer is still being made it stays: it will be the message.
    if (!answering.has(callUuid)) afterRing.forget(callUuid);
    if (open.size > 0) return;
    clearInterval(looks);
    looks = undefined;
  }
  async function look(): Promise<void> {
    if (looking) return;
    looking = true;
    try {
      await Promise.all([...open].map(async ([callUuid, call]) => {
        const now = Date.now();
        if (now > call.until) return over(callUuid);
        if (now < call.next) return;
        const seen = await d.rooms.lookAt(call.sessionId, () => lostBot.set(callUuid, 'lost'));
        if (seen === 'gone') return over(callUuid);
        // The room could not be deleted, and the bot came back.
        if (seen === 'company' && open.has(callUuid)) lostBot.forget(callUuid);
        call.next = now + (seen === 'alone' ? LOOK_ALONE_MS : LOOK_MS);
      }));
    } catch {
      d.note('phone_inbound_cleanup_failed');
    } finally {
      looking = false;
    }
  }
  function lookAfter(callUuid: string, sessionId: string, attemptId: string): void {
    const now = Date.now();
    open.set(callUuid, { sessionId, attemptId, until: now + LOOK_UNTIL_MS, next: now + LOOK_MS });
    if (looks !== undefined) return;
    looks = setInterval(() => { void look(); }, LOOK_ALONE_MS);
    looks.unref?.();
  }

  /** The bridge this process gave this call, while it is not known to be over: a repeat gets the same one. */
  function given(callUuid: string): InboundAnswer | null {
    const call = open.get(callUuid);
    if (call === undefined) return null;
    d.note('phone_inbound_bridged_again');
    return { kind: 'bridge', sessionId: call.sessionId, attemptId: call.attemptId };
  }

  function beside(work: () => Promise<unknown>): void {
    const p: Promise<unknown> = work().catch(() => d.note('phone_inbound_cleanup_failed')).finally(() => running.delete(p));
    running.add(p);
  }

  async function giveBack(callUuid: string, taken: Promise<unknown>): Promise<void> {
    await within(() => taken, ANSWER_GIVE_UP_MS);
    await within(() => d.server.release(callUuid), ANSWER_GIVE_UP_MS);
  }

  /**
   * Ends the attempt, then gives the server back and takes the room away. `made` settles when no request
   * that could still make the room is on its way. Tried twice; if both fail the lease ends the attempt.
   * `mayHold`: who may be in the room and it is still taken away.
   */
  async function putBack(
    callUuid: string, reason: UnbridgedReason, taken: Promise<unknown>, made: Promise<unknown>, mayHold: (ended: string) => MayHold,
    first?: Awaited<ReturnType<InboundCallStore['end']>>,
  ): Promise<void> {
    let end = first;
    for (let attempt = 0; end === undefined && attempt < 2; attempt += 1) {
      if (attempt > 0) await sleep(1_000);
      const r = await within(() => d.store.end(callUuid, reason, new Date()), ANSWER_GIVE_UP_MS);
      if (r.state === 'ok') end = r.value;
    }
    if (end === undefined) d.note('phone_inbound_end_failed');
    if (end?.status === 'answered') return;
    const endedAt = Date.now();
    const removeRoom = async (): Promise<void> => {
      await within(() => made, ANSWER_GIVE_UP_MS);
      if (end === undefined || end.roomName === null) return;
      const who = mayHold(end.status);
      if (who === 'anybody' && end.status === 'ended' && Date.now() - endedAt <= SAME_ACT_MS) await d.rooms.deleteRoom(end.roomName);
      else await d.rooms.deleteRoomIfOver(end.roomName, who);
    };
    await Promise.all([giveBack(callUuid, taken), removeRoom()]);
  }

  /** From "bot" to the bridge. Gives the reason when it does not get there. */
  async function toTheBot(
    call: AdmittedCall, config: PhoneInboundConfig, deadlineAt: number, way: Over, room: Promise<PreparedRoom | NotBridged>,
  ): Promise<{ readonly sessionId: string } | NotBridged> {
    const start = Date.now();
    const registered = async (untilMs: number): Promise<UnbridgedReason | null> => {
      const r = await within(() => d.server.waitRegistered(call.callUuid, untilMs), untilMs - Date.now() + 50);
      if (r.state !== 'ok') return r.state === 'late' ? 'deadline' : 'worker_no_join';
      return r.value === 'registered' ? null : r.value === 'timeout' ? 'deadline' : 'worker_no_join';
    };
    // Whichever fails first decides; neither waits for the other to fail.
    let registeredAt = 0;
    const ready = await new Promise<PreparedRoom | NotBridged>((resolve) => {
      let prepared: PreparedRoom | null = null;
      const both = (): void => { if (prepared !== null && registeredAt > 0) resolve(prepared); };
      void room.then((r) => {
        if (typeof r === 'string') return resolve(r);
        prepared = r;
        both();
      });
      void registered(deadlineAt).then((failed) => {
        if (failed !== null) return resolve(failed);
        registeredAt = Date.now();
        d.step('registered', registeredAt - start);
        both();
      });
    });
    if (typeof ready === 'string') return ready;
    if (Date.now() - registeredAt > REGISTERED_FRESH_MS) {
      const failed = await registered(Math.min(Date.now() + RECHECK_MS, deadlineAt));
      if (failed !== null) return failed;
    }
    if (way.is) return 'deadline';
    way.room = ready;
    const bot = d.rooms.dispatch(call, ready);
    way.sent = bot.work;
    if (!(await bot.result)) return 'room_error';
    const joined = await d.rooms.waitForBot(ready, Math.min(Date.now() + config.barrierMs, deadlineAt), () => way.is);
    if (joined !== 'joined') return joined;
    if (way.is) return 'deadline';
    const markStart = Date.now();
    const marked = await within(() => d.store.markBarrier(call.callUuid, new Date()), deadlineAt - Date.now());
    d.step('mark', Date.now() - markStart);
    if (marked.state !== 'ok') return marked.state === 'late' ? 'deadline' : 'barrier';
    // Not live: a retry of this request, or the hang-up, ended the attempt. Whoever did has answered.
    return marked.value ? { sessionId: ready.sessionId } : 'replay';
  }

  async function bridge(
    i: InboundAnswerInput, route: Extract<InboundRoute, { kind: 'bot' }>, taken: Promise<unknown>, state: Answering,
  ): Promise<InboundAnswer> {
    const call: AdmittedCall = {
      callUuid: i.callUuid, attemptId: route.attemptId, epoch: route.epoch, engagementId: route.engagementId,
      candidateId: route.candidateId, roleId: route.roleId, existingSessionId: route.existingSessionId,
    };
    const deadlineAt = i.startedAt + i.config.deadlineMs;
    const way: Over = { is: false };
    const made = d.rooms.prepare(call, () => way.is);
    let timer: ReturnType<typeof setTimeout> | undefined;
    const outcome = await Promise.race([
      toTheBot(call, i.config, deadlineAt, way, made.result).catch(() => 'room_error' as const),
      new Promise<UnbridgedReason>((resolve) => {
        timer = setTimeout(() => resolve('deadline'), Math.max(0, deadlineAt - Date.now()));
        state.stop = () => resolve('caller_left');
      }),
    ]);
    way.is = true;
    clearTimeout(timer);
    d.step('total', Date.now() - i.startedAt);
    if (typeof outcome !== 'string') {
      d.note('phone_inbound_bridged');
      if (way.room?.ours) sentIn.set(i.callUuid, true);
      lookAfter(i.callUuid, outcome.sessionId, route.attemptId);
      return { kind: 'bridge', sessionId: outcome.sessionId, attemptId: route.attemptId };
    }
    d.note(`phone_inbound_unbridged_${outcome}`);
    beside(() => putBack(i.callUuid, outcome === 'occupied' ? 'room_error' : outcome, taken,
      Promise.all([made.work, way.sent]), () => (outcome !== 'occupied' && way.room?.ours === true ? 'anybody' : 'nobody')));
    return { kind: 'greeting', greeting: 'open' };
  }

  /** The database said something else than "bot": the server is given back, and an old room of theirs goes if it is empty. */
  function notTheBot(callUuid: string, route: Exclude<InboundRoute, { kind: 'bot' }>, woken: boolean, taken: Promise<unknown>): void {
    const roomName = route.kind === 'recorded' ? route.roomName : null;
    if (!woken && roomName === null) return;
    beside(() => Promise.all([
      giveBack(callUuid, taken), roomName === null ? undefined : d.rooms.deleteRoomIfOver(roomName, 'nobody'),
    ]));
  }

  async function answer(i: InboundAnswerInput, state: Answering): Promise<InboundAnswer> {
    const gate = inboundGate(i, d.server);
    if (!gate.ask) return given(i.callUuid) ?? { kind: 'today' };
    const hungUpHere = (): boolean => state.left || left.get(i.callUuid) === true;
    if (i.askedBefore !== true) {
      if (workedOn >= MAX_AT_ONCE) {
        d.note('phone_inbound_too_many_here');
        return { kind: 'today' };
      }
      workedOn += 1;
      state.counted = true;
    }
    const nothing = Promise.resolve();
    // An own handler: whatever `take` does, it can neither reject here nor be left unhandled.
    const taken: Promise<unknown> = gate.wake
      ? (async () => d.server.take(i.callUuid, i.from))().catch(() => undefined) : nothing;
    const asked = (async () => d.store.answer({
      callUuid: i.callUuid, from: i.from, to: i.to, now: i.now, honourHalt: i.config.honourHalt, audience: i.config.audience,
      allowDigests: gate.digests, unknownClips: i.config.unknownClips && i.clipsUsable, infoCalls: i.config.infoCalls,
    }))();
    let there: Promise<boolean> | undefined;
    const wasThere = (): Promise<boolean> => (there ??= within(
      () => d.server.waitRegistered(i.callUuid, Date.now() + THERE_WAIT_MS), THERE_WAIT_MS + 50,
    ).then((r) => r.state === 'ok' && r.value === 'registered'));
    const slow = gate.wake ? setTimeout(() => { void wasThere(); }, THERE_AFTER_MS) : undefined;
    const first = await within(() => asked, SQL_WAIT_MS);
    clearTimeout(slow);
    d.step('sql', Date.now() - i.startedAt);
    if (first.state !== 'ok') {
      d.note(first.state === 'late' ? 'phone_inbound_sql_late' : 'phone_inbound_sql_failed');
      const same = given(i.callUuid);
      if (same !== null) return same;
      // The late answer may take the server again, and gives it back again below.
      if (gate.wake) beside(async () => { if (!await wasThere()) await giveBack(i.callUuid, taken); });
      // The caller hears the message. If the late answer is "bot" for this request, the attempt ends. If it is for
      // an earlier one, or if there is none, the caller may be with the bot: only their hang-up ends that.
      beside(async () => {
        const later = await within(() => asked, ANSWER_GIVE_UP_MS);
        const route = later.state === 'ok' ? later.value : null;
        if (hungUpHere()) await putBack(i.callUuid, 'caller_left', taken, nothing, notKnown);
        else if (route?.kind === 'bot' && !route.replay) await putBack(i.callUuid, 'deadline', taken, nothing, notKnown);
        else if (route !== null && route.kind !== 'bot') notTheBot(i.callUuid, route, gate.wake, taken);
      });
      return { kind: 'today_bounded' };
    }
    const route = first.value;
    if (route.kind !== 'bot') {
      if (route.kind === 'recorded' && route.fallback !== null && /^[a-z_]{1,24}$/.test(route.fallback)) {
        d.note(`phone_inbound_recorded_${route.fallback}`);
      }
      notTheBot(i.callUuid, route, gate.wake, taken);
      return route.kind === 'recorded' ? { kind: 'greeting', greeting: route.greeting } : { kind: route.kind };
    }
    if (hungUpHere()) {
      d.note('phone_inbound_unbridged_caller_left');
      beside(() => putBack(i.callUuid, 'caller_left', taken, nothing, notKnown));
      return { kind: 'greeting', greeting: 'open' };
    }
    if (route.replay && route.existingSessionId !== null) {
      // The first request got the bot into the room and its reply was lost: the same reply again.
      d.note('phone_inbound_bridged_again');
      lookAfter(i.callUuid, route.existingSessionId, route.attemptId);
      return { kind: 'bridge', sessionId: route.existingSessionId, attemptId: route.attemptId };
    }
    if (route.replay) {
      // Live, and no room is known to send them to. Not this request's to end.
      d.note('phone_inbound_unbridged_replay');
      return { kind: 'greeting', greeting: 'open' };
    }
    state.ring?.();
    return bridge(i, route, taken, state);
  }

  return {
    async answer(i) {
      const rung = afterRing.get(i.callUuid);
      if (rung !== undefined) return i.ring === true ? { kind: 'ring' } : rung;
      const first = answering.get(i.callUuid)?.reply;
      if (first !== undefined) return first;
      const state: Answering = { left: false };
      answering.set(i.callUuid, state);
      const result = (async (): Promise<InboundAnswer> => {
        try {
          return await answer(i, state);
        } catch {
          d.note('phone_inbound_answer_failed');
          return { kind: 'today_bounded' };
        } finally {
          if (state.counted) workedOn -= 1;
          answering.delete(i.callUuid);
        }
      })();
      state.reply = i.ring !== true ? result : new Promise((resolve) => {
        state.ring = () => {
          afterRing.set(i.callUuid, result);
          d.step('ring', Date.now() - i.startedAt);
          resolve({ kind: 'ring' });
        };
        void result.then(resolve);
      });
      return state.reply;
    },

    async goOn(callUuid) {
      const known = afterRing.get(callUuid) ?? given(callUuid);
      if (known !== null) return known;
      // This process was started a moment ago, or another machine rang. The caller is not in a room yet, so
      // whatever there is of the call can go.
      d.note('phone_inbound_ring_unknown');
      const nothing = Promise.resolve();
      beside(() => putBack(callUuid, 'replay', nothing, nothing, (ended) => (ended === 'ended' ? 'bots' : 'nobody')));
      return { kind: 'greeting', greeting: 'open' };
    },

    async dialResult(callUuid) {
      over(callUuid);
      const until = Date.now() + DIAL_RESULT_WAIT_MS;
      const nothing = Promise.resolve();
      const asked = (async () => d.store.end(callUuid, 'dial_failed', new Date()))();
      const r = await within(() => asked, DIAL_RESULT_WAIT_MS);
      if (r.state !== 'ok') {
        d.note('phone_inbound_dial_result_failed');
        beside(async () => {
          const later = await within(() => asked, ANSWER_GIVE_UP_MS);
          const end = later.state === 'ok' ? later.value : undefined;
          await putBack(callUuid, 'dial_failed', nothing, nothing, justEnded, end);
        });
        return 'goodbye';
      }
      const { status } = r.value;
      if (status === 'answered') {
        const lost = lostBot.get(callUuid);
        if (lost === 'lost') {
          // The keys of the message stopped counting long ago. They are offered only when the database has said
          // that they count again: a 9 that is pressed and lost would be a promise broken.
          const again = await within(() => d.store.botLost(callUuid, new Date()), until - Date.now());
          if (again.state !== 'ok' || !again.value) {
            d.note('phone_inbound_keys_failed');
            return 'goodbye';
          }
          lostBot.set(callUuid, 'keys');
        }
        if (lost !== undefined) return 'fallback';
        beside(async () => {
          const marked = await within(() => d.store.markBridged(callUuid), ANSWER_GIVE_UP_MS);
          if (marked.state !== 'ok') d.note('phone_inbound_mark_bridged_failed');
        });
        return 'answered';
      }
      if (status === 'not_found' || status === 'invalid') return 'goodbye';
      beside(() => putBack(callUuid, 'dial_failed', nothing, nothing, justEnded, r.value));
      return 'fallback';
    },

    hungUp(callUuid, saidToday = false) {
      left.set(callUuid, true);
      over(callUuid);
      const state = answering.get(callUuid);
      if (state) {
        // The answer is still being worked out here: it puts everything back itself.
        state.left = true;
        state.stop?.();
        return;
      }
      if (saidToday) return;
      const nothing = Promise.resolve();
      // Bridged by a process that is gone, or by another machine: the room is found through the stored attempt.
      beside(() => putBack(callUuid, 'caller_left', nothing, nothing,
        (ended) => (ended !== 'ended' ? 'nobody' : sentIn.get(callUuid) === true ? 'anybody' : 'bots')));
    },

    async idle() {
      while (running.size > 0) await Promise.all([...running]);
    },
  };
}
