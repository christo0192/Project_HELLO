/**
 * The candidate left the Meet call, or came back (owner call 2026-12-28: Lexy interviewed an empty room).
 *
 * The bridge page is the voice worker's "participant" and it stays when the candidate leaves Meet, so the
 * worker cannot see it. For every participant join or leave of a call in progress this module works out
 * from the durable join and leave rows whether the candidate is in the call and tells the session's room:
 * one attribute on the Meet bridge participant, `r1_meet_candidate` = `in:<ms>` or `left:<ms>`, `<ms>` the
 * time Recall gave the event. The structured interviewer pauses on it (r1_structured_left.py); the
 * role-play worker does not read it.
 *
 * Missing a real leave is acceptable; stopping an interview with the candidate there is not. So while
 * anybody who may be the candidate is in the call the state is `in`, and a `left` is always undone by a
 * later `in` (never an older time, and never lost: see the push).
 *
 * Its own path (no switch): it does not depend on `R1_MEET_MEDIA_REQUIRED` or the integrity watcher, and
 * its attribute is never part of the media push. A failed push throws a closed code, so the queue retries
 * the job (its own step is safe to run again). A room or bridge that is not there is nothing to tell (every
 * interview starts so), except an `in` after somebody left: the worker may still hold a `left`, so that
 * job fails too and tells it when the bridge is back. The last attempt only logs: a job that fails for good
 * is deleted, and its join or leave row with it (event-handler.ts).
 */
import { R1MeetJobError } from './jobs.js';
import type { R1MeetMediaPushAnswer } from './media.js';
import type { R1MeetParticipantEventRow } from './runtime-store.js';

/** The attribute on the bridge participant. The worker reads the same name (r1_structured_left.py). */
export const R1_MEET_CANDIDATE_ATTRIBUTE = 'r1_meet_candidate';
/** Write, read again, write again: at most this many writes per event. */
export const R1_MEET_CANDIDATE_PUSH_PASSES = 3;
/** The closed code of an `in` that could not be told and may have to undo a `left`. */
export const R1_MEET_CANDIDATE_NO_BRIDGE = 'r1_meet_candidate_no_bridge';
/** The log category of a state that could not be told on the job's last attempt. */
export const R1_MEET_CANDIDATE_NOT_TOLD = 'r1_meet_candidate_not_told';

export interface R1MeetCandidatePresence {
  readonly state: 'in' | 'left';
  /** Recall's time (epoch ms): of the leave that emptied the call, or of the newest row for `in`. */
  readonly atMs: number;
  /** Somebody who counts has left before: a `left` may have been pushed. */
  readonly someoneLeft: boolean;
}

/** The port: sets `attributes` on the session room's bridge participant (media-ports.ts `push`). */
export interface R1MeetCandidatePresenceDeps {
  push(sessionId: string, attributes: Readonly<Record<string, string>>): Promise<R1MeetMediaPushAnswer>;
}

type PresenceEvent = Pick<R1MeetParticipantEventRow, 'type' | 'participantId' | 'isBot' | 'isHost' | 'occurredAt'>;

/** Oldest first by Recall's time; equal times in delivery order; a row with no time stays where it was delivered. */
function inEventOrder(newestDeliveryFirst: readonly PresenceEvent[]): { event: PresenceEvent; atMs: number | null }[] {
  let previous = 0;
  return [...newestDeliveryFirst]
    .reverse()
    .map((event) => {
      const ms = event.occurredAt === null ? Number.NaN : Date.parse(event.occurredAt);
      const atMs = Number.isSafeInteger(ms) && ms >= 0 ? ms : null;
      previous = atMs ?? previous;
      return { event, atMs, order: previous };
    })
    .sort((a, b) => a.order - b.order)
    .map(({ event, atMs }) => ({ event, atMs }));
}

/**
 * Whether the candidate is in the call after all the rows (newest delivery first), or null when nobody who
 * counts was there yet or a "left" has no time. The people present are replayed in event-time order, the
 * bot and rows without an id apart. Everybody counts except a Meet host once a guest was seen (only hosts
 * ever: a call with nobody else to interview):
 *  - somebody who counts is there: in. Of several, any may be the candidate;
 *  - nobody, and one was there before: left, at the time of the leave that emptied the call.
 * An `in` carries the time of the newest row of anybody, so it is never older than a `left` that fewer
 * rows gave. A leave without any join is otherwise ignored: nothing says they are not back. A join without
 * an id (not a bot's) is somebody whose leave cannot be matched: never `left` after it.
 */
export function r1MeetCandidatePresence(
  events: readonly PresenceEvent[],
  botParticipantId: number | null,
): R1MeetCandidatePresence | null {
  const here = new Map<number, boolean>(); // participant id -> is the Meet host
  let guestSeen = false;
  let unmatched = false;
  let someoneLeft = false;
  let newestMs: number | null = null;
  let emptiedMs: number | null = null;
  const counting = (): number => [...here.values()].filter((host) => !guestSeen || !host).length;
  for (const { event, atMs } of inEventOrder(events)) {
    const id = event.participantId;
    if (id === botParticipantId && id !== null) continue;
    if (id === null) {
      if (event.type === 'leave' || event.isBot === true) continue;
      unmatched = true;
      newestMs = atMs ?? newestMs;
      continue;
    }
    newestMs = atMs ?? newestMs;
    if (event.type === 'join') {
      if (here.has(id)) continue;
      here.set(id, event.isHost === true);
      guestSeen ||= event.isHost !== true;
      continue;
    }
    const before = counting();
    here.delete(id);
    const after = counting();
    someoneLeft ||= after < before;
    if (after === 0 && before > 0) emptiedMs = atMs;
  }
  const state = unmatched || counting() > 0 ? 'in' : 'left';
  const at = state === 'in' ? newestMs : emptiedMs;
  if (at === null || (state === 'left' && !someoneLeft)) return null;
  return Object.freeze({ state, atMs: at, someoneLeft });
}

/** Tell the room of `sessionId` (see the header). `read` returns the state the rows hold now. */
export async function pushR1MeetCandidatePresence(
  deps: R1MeetCandidatePresenceDeps,
  sessionId: string,
  read: () => Promise<R1MeetCandidatePresence | null>,
): Promise<void> {
  let state = await read();
  for (let pass = 0; state !== null && pass < R1_MEET_CANDIDATE_PUSH_PASSES; pass += 1) {
    const written = `${state.state}:${state.atMs}`;
    if ((await deps.push(sessionId, { [R1_MEET_CANDIDATE_ATTRIBUTE]: written })) === 'no_bridge') {
      if (state.state === 'in' && state.someoneLeft) throw new R1MeetJobError(R1_MEET_CANDIDATE_NO_BRIDGE);
      return;
    }
    state = await read(); // a newer row may have landed meanwhile
    if (state !== null && `${state.state}:${state.atMs}` === written) return;
  }
}
