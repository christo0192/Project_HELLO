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
 * A call that does not reach the bot is put back: the attempt is ended in the database, its room is deleted,
 * and the server is given back once both questions have been answered, never before.
 *
 * Log lines are fixed codes and milliseconds. The number and its digest are only passed on.
 */
import { createHash } from 'node:crypto';
import type { AdmittedCall, InboundRooms, PreparedRoom, UnbridgedReason } from '../livekit-phone-inbound/bridge/room.js';
import { sleep, within } from '../livekit-phone-inbound/bridge/within.js';
import type { PhoneInboundServer } from '../livekit-phone-inbound/server/index.js';
import type { PhoneInboundConfig } from './config.js';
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
  | { readonly kind: 'bridge'; readonly sessionId: string; readonly attemptId: string };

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
}

export interface InboundCalls {
  answer(i: InboundAnswerInput): Promise<InboundAnswer>;
  /** The bridge is over. `fallback`: they never talked, so the recorded message follows. */
  dialResult(callUuid: string): Promise<'answered' | 'fallback' | 'goodbye'>;
  hungUp(callUuid: string): void;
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
/** A "registered" older than this is read again before the dispatch: the caller may have hung up since. */
const REGISTERED_FRESH_MS = 250;
const RECHECK_MS = 300;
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

export function createInboundCalls(d: InboundCallsDeps): InboundCalls {
  const running = new Set<Promise<unknown>>();
  /** The calls this process is answering right now, and how to stop one. */
  const answering = new Map<string, { left: boolean; stop?: () => void }>();
  /** Hang-ups of the last minute, for one that comes before the database has said what the call is. */
  const left = new Map<string, number>();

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
   */
  async function putBack(
    callUuid: string, reason: UnbridgedReason, taken: Promise<unknown>, made: Promise<unknown>,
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
      if (end.status === 'ended' && Date.now() - endedAt <= SAME_ACT_MS) await d.rooms.deleteRoom(end.roomName);
      else await d.rooms.deleteRoomIfOver(end.roomName);
    };
    await Promise.all([giveBack(callUuid, taken), removeRoom()]);
  }

  /** From "bot" to the bridge. Gives the reason when it does not get there. */
  async function toTheBot(
    call: AdmittedCall, config: PhoneInboundConfig, deadlineAt: number, over: { is: boolean; sent?: Promise<unknown> },
    room: Promise<PreparedRoom | UnbridgedReason>,
  ): Promise<{ readonly sessionId: string } | UnbridgedReason> {
    const start = Date.now();
    const registered = async (untilMs: number): Promise<UnbridgedReason | null> => {
      const r = await within(() => d.server.waitRegistered(call.callUuid, untilMs), untilMs - Date.now() + 50);
      if (r.state !== 'ok') return r.state === 'late' ? 'deadline' : 'worker_no_join';
      return r.value === 'registered' ? null : r.value === 'timeout' ? 'deadline' : 'worker_no_join';
    };
    // Whichever fails first decides; neither waits for the other to fail.
    let registeredAt = 0;
    const ready = await new Promise<PreparedRoom | UnbridgedReason>((resolve) => {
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
    if (over.is) return 'deadline';
    const bot = d.rooms.dispatch(call, ready);
    over.sent = bot.work;
    if (!(await bot.result)) return 'room_error';
    const joined = await d.rooms.waitForBot(ready, Math.min(Date.now() + config.barrierMs, deadlineAt), () => over.is);
    if (joined !== 'joined') return joined;
    if (over.is) return 'deadline';
    const markStart = Date.now();
    const marked = await within(() => d.store.markBarrier(call.callUuid, new Date()), deadlineAt - Date.now());
    d.step('mark', Date.now() - markStart);
    if (marked.state !== 'ok') return marked.state === 'late' ? 'deadline' : 'barrier';
    // Not live: a retry of this request, or the hang-up, ended the attempt. Whoever did has answered.
    return marked.value ? { sessionId: ready.sessionId } : 'replay';
  }

  async function bridge(
    i: InboundAnswerInput, route: Extract<InboundRoute, { kind: 'bot' }>, taken: Promise<unknown>, state: { left: boolean; stop?: () => void },
  ): Promise<InboundAnswer> {
    const call: AdmittedCall = {
      callUuid: i.callUuid, attemptId: route.attemptId, epoch: route.epoch, engagementId: route.engagementId,
      candidateId: route.candidateId, roleId: route.roleId, existingSessionId: route.existingSessionId,
    };
    const deadlineAt = i.startedAt + i.config.deadlineMs;
    const over: { is: boolean; sent?: Promise<unknown> } = { is: false };
    const made = d.rooms.prepare(call, () => over.is);
    let timer: ReturnType<typeof setTimeout> | undefined;
    const outcome = await Promise.race([
      toTheBot(call, i.config, deadlineAt, over, made.result).catch(() => 'room_error' as const),
      new Promise<UnbridgedReason>((resolve) => {
        timer = setTimeout(() => resolve('deadline'), Math.max(0, deadlineAt - Date.now()));
        state.stop = () => resolve('caller_left');
      }),
    ]);
    over.is = true;
    clearTimeout(timer);
    d.step('total', Date.now() - i.startedAt);
    if (typeof outcome !== 'string') {
      d.note('phone_inbound_bridged');
      return { kind: 'bridge', sessionId: outcome.sessionId, attemptId: route.attemptId };
    }
    d.note(`phone_inbound_unbridged_${outcome}`);
    beside(() => putBack(i.callUuid, outcome, taken, Promise.all([made.work, over.sent])));
    return { kind: 'greeting', greeting: 'open' };
  }

  async function answer(i: InboundAnswerInput, state: { left: boolean; stop?: () => void }): Promise<InboundAnswer> {
    const gate = inboundGate(i, d.server);
    if (!gate.ask) return { kind: 'today' };
    const nothing = Promise.resolve();
    // An own handler: whatever `take` does, it can neither reject here nor be left unhandled.
    const taken: Promise<unknown> = gate.wake
      ? (async () => d.server.take(i.callUuid, i.from))().catch(() => undefined) : nothing;
    const asked = (async () => d.store.answer({
      callUuid: i.callUuid, from: i.from, to: i.to, now: i.now, honourHalt: i.config.honourHalt, audience: i.config.audience,
      allowDigests: gate.digests, unknownClips: i.config.unknownClips && i.clipsUsable, infoCalls: i.config.infoCalls,
    }))();
    const first = await within(() => asked, SQL_WAIT_MS);
    d.step('sql', Date.now() - i.startedAt);
    if (first.state !== 'ok') {
      d.note(first.state === 'late' ? 'phone_inbound_sql_late' : 'phone_inbound_sql_failed');
      // It may still say "bot", or have said it to nobody: the caller hears the message, so the attempt ends.
      beside(async () => {
        await within(() => asked, ANSWER_GIVE_UP_MS);
        await putBack(i.callUuid, 'deadline', taken, nothing);
      });
      return { kind: 'today_bounded' };
    }
    const route = first.value;
    if (route.kind !== 'bot') {
      if (route.kind === 'recorded' && route.fallback !== null && /^[a-z_]{1,24}$/.test(route.fallback)) {
        d.note(`phone_inbound_recorded_${route.fallback}`);
      }
      const roomName = route.kind === 'recorded' ? route.roomName : null;
      if (gate.wake || roomName !== null) {
        beside(() => Promise.all([
          giveBack(i.callUuid, taken), roomName === null ? nothing : d.rooms.deleteRoomIfOver(roomName),
        ]));
      }
      return route.kind === 'recorded' ? { kind: 'greeting', greeting: route.greeting } : { kind: route.kind };
    }
    if (route.replay && route.existingSessionId !== null) {
      // The first request got the bot into the room and its reply was lost: the same reply again.
      d.note('phone_inbound_bridged_again');
      return { kind: 'bridge', sessionId: route.existingSessionId, attemptId: route.attemptId };
    }
    const gone = state.left || left.has(i.callUuid);
    if (route.replay || gone) {
      const reason = gone ? 'caller_left' : 'replay';
      d.note(`phone_inbound_unbridged_${reason}`);
      beside(() => putBack(i.callUuid, reason, taken, nothing));
      return { kind: 'greeting', greeting: 'open' };
    }
    return bridge(i, route, taken, state);
  }

  return {
    async answer(i) {
      const state: { left: boolean; stop?: () => void } = { left: false };
      answering.set(i.callUuid, state);
      try {
        return await answer(i, state);
      } catch {
        d.note('phone_inbound_answer_failed');
        return { kind: 'today_bounded' };
      } finally {
        if (answering.get(i.callUuid) === state) answering.delete(i.callUuid);
      }
    },

    async dialResult(callUuid) {
      const nothing = Promise.resolve();
      const asked = (async () => d.store.end(callUuid, 'dial_failed', new Date()))();
      const r = await within(() => asked, DIAL_RESULT_WAIT_MS);
      if (r.state !== 'ok') {
        d.note('phone_inbound_dial_result_failed');
        beside(async () => {
          const later = await within(() => asked, ANSWER_GIVE_UP_MS);
          await putBack(callUuid, 'dial_failed', nothing, nothing, later.state === 'ok' ? later.value : undefined);
        });
        return 'goodbye';
      }
      const { status } = r.value;
      if (status === 'answered') {
        beside(async () => {
          const marked = await within(() => d.store.markBridged(callUuid), ANSWER_GIVE_UP_MS);
          if (marked.state !== 'ok') d.note('phone_inbound_mark_bridged_failed');
        });
        return 'answered';
      }
      if (status === 'not_found' || status === 'invalid') return 'goodbye';
      beside(() => putBack(callUuid, 'dial_failed', nothing, nothing, r.value));
      return 'fallback';
    },

    hungUp(callUuid) {
      const now = Date.now();
      for (const [id, at] of left) if (now - at > 60_000) left.delete(id);
      left.set(callUuid, now);
      const state = answering.get(callUuid);
      if (state) {
        // The answer is still being worked out here: it puts everything back itself.
        state.left = true;
        state.stop?.();
        return;
      }
      const nothing = Promise.resolve();
      beside(() => putBack(callUuid, 'caller_left', nothing, nothing));
    },

    async idle() {
      while (running.size > 0) await Promise.all([...running]);
    },
  };
}
