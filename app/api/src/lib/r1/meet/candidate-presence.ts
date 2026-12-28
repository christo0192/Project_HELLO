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
 * It never guesses: when it is not clear who the candidate is, nothing is pushed and the interview goes on
 * as before. Missing a real leave is acceptable; stopping an interview with the candidate there is not.
 *
 * Its own path (no switch): it does not depend on `R1_MEET_MEDIA_REQUIRED` or the integrity watcher, and
 * its attribute is never part of the media push. A failed push throws a closed code, so the queue retries
 * the job (its own step is safe to run again); a room or bridge that is not there is nothing to tell.
 */
import type { R1MeetMediaPushAnswer } from './media.js';
import type { R1MeetParticipantEventRow } from './runtime-store.js';

/** The attribute on the bridge participant. The worker reads the same name (r1_structured_left.py). */
export const R1_MEET_CANDIDATE_ATTRIBUTE = 'r1_meet_candidate';
/** Write, read again, write again: at most this many writes per event. */
export const R1_MEET_CANDIDATE_PUSH_PASSES = 3;

export interface R1MeetCandidatePresence {
  readonly state: 'in' | 'left';
  /** Recall's time of the event that made it so (epoch ms). */
  readonly atMs: number;
}

/** The port: sets `attributes` on the session room's bridge participant (media-ports.ts `push`). */
export interface R1MeetCandidatePresenceDeps {
  push(sessionId: string, attributes: Readonly<Record<string, string>>): Promise<R1MeetMediaPushAnswer>;
}

type PresenceEvent = Pick<R1MeetParticipantEventRow, 'type' | 'participantId' | 'isHost' | 'occurredAt'>;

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
 * Whether the candidate is in the call after all the rows (newest delivery first), or null when that is
 * not clear. The people present are replayed in event-time order, the bot and rows without an id apart:
 *  - one person who is not the Meet host: the candidate, in;
 *  - two or more of them: not clear;
 *  - none: the candidate has left when such a person was there before, whether or not a host stays;
 *  - only hosts were ever there: the one host is the candidate (a call with nobody else to interview).
 * A person whose leave came without any join is ignored: nothing says they are not back.
 */
export function r1MeetCandidatePresence(
  events: readonly PresenceEvent[],
  botParticipantId: number | null,
): R1MeetCandidatePresence | null {
  const here = new Map<number, boolean>(); // participant id -> is the Meet host
  let guestSeen = false;
  let now: { state: 'in' | 'left' | null; who: number | null; atMs: number | null } = { state: null, who: null, atMs: null };
  for (const { event, atMs } of inEventOrder(events)) {
    const id = event.participantId;
    if (id === null || id === botParticipantId) continue;
    if (event.type === 'join') {
      if (here.has(id)) continue;
      here.set(id, event.isHost === true);
      guestSeen ||= event.isHost !== true;
    } else if (!here.delete(id)) {
      continue;
    }
    const people = [...here].filter(([, host]) => !guestSeen || !host).map(([who]) => who);
    const state = people.length === 0 ? 'left' : people.length === 1 ? 'in' : null;
    const who = people.length === 1 ? people[0]! : null;
    if (state !== now.state || who !== now.who) now = { state, who, atMs };
  }
  return now.state === null || now.atMs === null ? null : Object.freeze({ state: now.state, atMs: now.atMs });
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
    if ((await deps.push(sessionId, { [R1_MEET_CANDIDATE_ATTRIBUTE]: written })) === 'no_bridge') return;
    state = await read(); // a newer row may have landed meanwhile
    if (state !== null && `${state.state}:${state.atMs}` === written) return;
  }
}
