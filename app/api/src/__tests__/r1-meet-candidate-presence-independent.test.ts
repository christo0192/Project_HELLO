/**
 * Independent tests of the candidate's presence in the Meet call (owner call 2026-12-28, fault 3).
 *
 * Written from the requirement, not from the code. The rule:
 *  - while at least one counted person is in the call the state is `in`, also with two or more people;
 *    the bot never counts, and a Meet host does not count once a guest has been seen;
 *  - `left` only when nobody counted is there and somebody was before; its time is the leave that emptied
 *    the call;
 *  - `in` carries the time of the newest join or leave that changed who is there, and the worker takes an
 *    `in` with the same time as the last `left`;
 *  - a missing bridge for an `in` after a leave makes the job retry.
 *
 * What must hold above all: a candidate who IS there is never treated as gone. So the main test does not
 * look at one answer; it plays every delivery order of every short call through the function and through
 * the worker's own "newest time wins" reading, and looks at what the worker believes at the end.
 *
 * Fake data only.
 */
import { describe, expect, it } from 'vitest';
import { armBridge } from '../lib/r1/meet/arm.js';
import { ensureBot } from '../lib/r1/meet/bot-flow.js';
import { r1MeetCandidatePresence, type R1MeetCandidatePresence } from '../lib/r1/meet/candidate-presence.js';
import { r1MeetRecallEventDefinition } from '../lib/r1/meet/event-handler.js';
import type { R1MeetParticipantEventRow } from '../lib/r1/meet/runtime-store.js';
import { BRIDGE_PAGE_URL, BRIDGE_SOURCE, createR1MeetHarness, fixtureId } from './support/r1-meet-harness.js';

const T0 = Date.parse('2030-01-01T10:00:00.000Z');
const BOT = 1;
const HOST = 7;
const iso = (ms: number): string => new Date(ms).toISOString();

type Event = readonly [type: 'join' | 'leave', id: number | null, second: number | null];

/** The function's answer for rows given in delivery order (the store hands them newest first). */
function answer(events: readonly Event[]): R1MeetCandidatePresence | null {
  const rows: R1MeetParticipantEventRow[] = events.map(([type, id, second]) => ({
    type, participantId: id, isBot: id === BOT, isHost: id === HOST, occurredAt: second === null ? null : iso(T0 + second * 1000),
  }));
  return r1MeetCandidatePresence(rows.reverse(), BOT);
}

/** What the worker believes after every delivery was pushed: newest time wins, `in` also on the same time. */
function worker(events: readonly Event[]): 'in' | 'left' {
  let believes: 'in' | 'left' = 'in'; // a call in progress: they are there until told otherwise
  let newest = -1;
  for (let n = 1; n <= events.length; n += 1) {
    const now = answer(events.slice(0, n));
    if (now === null) continue;
    if (now.atMs > newest || (now.atMs === newest && now.state === 'in')) {
      believes = now.state;
      newest = now.atMs;
    }
  }
  return believes;
}

/** Who is there at the end, from the events in the order they happened. */
function truth(happened: readonly Event[]): 'in' | 'left' | 'nobody yet' {
  const here = new Set<number>();
  let guest = false;
  for (const [type, id] of happened) {
    if (id === null || id === BOT) continue;
    if (type === 'join') here.add(id);
    else here.delete(id);
    guest ||= id !== HOST;
  }
  const counted = [...here].filter((id) => !guest || id !== HOST);
  if (counted.length > 0) return 'in';
  return happened.some(([, id]) => id !== null && id !== BOT) ? 'left' : 'nobody yet';
}

/** Every call of `length` joins and leaves of these people that can really happen, 10 seconds apart. */
function calls(people: readonly number[], length: number): Event[][] {
  let all: Event[][] = [[]];
  for (let n = 0; n < length; n += 1) {
    all = all.flatMap((call) => people.map((id): Event[] => {
      const there = call.filter((event) => event[1] === id).length % 2 === 1;
      return [...call, [there ? 'leave' : 'join', id, (n + 1) * 10]];
    }));
  }
  return all;
}

function orders<T>(items: readonly T[]): T[][] {
  if (items.length < 2) return [[...items]];
  return items.flatMap((item, n) => orders([...items.slice(0, n), ...items.slice(n + 1)]).map((rest) => [item, ...rest]));
}

const show = (events: readonly Event[]): string => events.map(([type, id, second]) => `${type} ${id}@${second}`).join(', ');

/** Delivery orders after which the worker thinks a person who is there has gone. */
function wronglyGone(people: readonly number[], length: number): string[] {
  const wrong: string[] = [];
  for (const call of calls(people, length)) {
    if (truth(call) !== 'in') continue;
    for (const delivered of orders(call)) if (worker(delivered) === 'left') wrong.push(show(delivered));
  }
  return wrong;
}

describe('a candidate who is there is never treated as gone', () => {
  for (const length of [2, 3, 4, 5]) {
    it(`two devices of the candidate, ${length} events, every delivery order`, () => {
      expect(wronglyGone([5, 6], length).slice(0, 5)).toEqual([]);
    });
    it(`the candidate and a host, ${length} events, every delivery order`, () => {
      expect(wronglyGone([5, HOST], length).slice(0, 5)).toEqual([]);
    });
  }
  it('two devices, a host and the bot, 4 events, every delivery order', () => {
    expect(wronglyGone([5, 6, HOST, BOT], 4).slice(0, 5)).toEqual([]);
  });

  it('every row delivered twice', () => {
    for (const call of calls([5, 6], 4)) {
      if (truth(call) !== 'in') continue;
      expect(worker(call.flatMap((event) => [event, event])), show(call)).toBe('in');
      expect(worker([...call, ...call]), show(call)).toBe('in');
    }
  });

  const fixed: ReadonlyArray<readonly [string, readonly Event[]]> = [
    ['the second device\'s join is delivered after the first one\'s leave', [['join', 5, 0], ['leave', 5, 100], ['join', 6, 90]]],
    ['a guest\'s join is delivered after the host left', [['join', HOST, 0], ['leave', HOST, 100], ['join', 5, 50]]],
    ['they come back together with a second person', [['join', 5, 0], ['leave', 5, 60], ['join', 5, 80], ['join', 6, 80]]],
    ['they come back and that row has no time', [['join', 5, 0], ['leave', 5, 60], ['join', 5, null]]],
    ['their second device has no id and the first one leaves', [['join', 5, 0], ['join', null, 50], ['leave', 5, 60]]],
    ['only the bot leaves', [['join', 5, 0], ['leave', BOT, 60]]],
    ['a leave with no id', [['join', 5, 0], ['leave', null, 60]]],
    ['a late row of a device that never joined', [['join', 5, 0], ['leave', 6, 60]]],
  ];
  it.each(fixed)('%s', (_label, delivered) => {
    expect(worker(delivered)).toBe('in');
  });
});

describe('a candidate who left is told', () => {
  it('in every short call delivered in order, and never before', () => {
    for (const people of [[5, 6], [5, HOST]]) {
      for (const call of calls(people, 5)) {
        for (let n = 1; n <= call.length; n += 1) {
          expect(worker(call.slice(0, n)), show(call.slice(0, n))).toBe(truth(call.slice(0, n)));
        }
      }
    }
  });

  it('`left` carries the leave that emptied the call', () => {
    expect(answer([['join', 5, 10], ['leave', 5, 60]])).toMatchObject({ state: 'left', atMs: T0 + 60_000 });
    expect(answer([['join', 5, 10], ['join', 6, 20], ['leave', 5, 60], ['leave', 6, 61]])).toMatchObject({ state: 'left', atMs: T0 + 61_000 });
    expect(answer([['join', HOST, 5], ['join', 5, 10], ['leave', 5, 60], ['leave', HOST, 70]])).toMatchObject({ state: 'left', atMs: T0 + 60_000 });
  });

  it('two people are `in`, with the time of the last change', () => {
    expect(answer([['join', 5, 10], ['join', 6, 20]])).toMatchObject({ state: 'in', atMs: T0 + 20_000 });
    expect(answer([['join', 5, 10], ['join', 6, 20], ['leave', 6, 30]])).toMatchObject({ state: 'in', atMs: T0 + 30_000 });
  });

  it('nothing is said before anybody was there', () => {
    expect(answer([])).toBeNull();
    expect(answer([['join', BOT, 0], ['leave', BOT, 60]])).toBeNull();
    expect(answer([['leave', 5, 60]])).toBeNull();
  });
});

describe('the job', () => {
  type Answer = 'ok' | 'no_bridge';

  async function call() {
    let n = 0;
    const h = createR1MeetHarness({
      env: { R1_MEET_VIDEO_ENABLED: 'off', R1_MEET_MEDIA_REQUIRED: 'off', R1_MEET_INTEGRITY: 'off' },
      random: (bytes: number) => Buffer.alloc(bytes, ++n),
    });
    const w = { pushed: [] as string[], bridge: 'ok' as Answer };
    (h.deps as { candidatePresence?: unknown }).candidatePresence = {
      async push(_sessionId: string, attributes: Record<string, string>): Promise<Answer> {
        if (w.bridge === 'ok') w.pushed.push(attributes.r1_meet_candidate!);
        return w.bridge;
      },
    };
    const created = await h.createBooking({ startAt: iso(h.now() + 60_000) });
    await ensureBot(h.deps, created.bookingId, h.meta());
    const booking = h.db.booking(created.bookingId)!;
    const id = booking.id as string;
    const botId = booking.recall_bot_id as string;
    h.recall.markDispatched(botId);
    h.recall.setStatus(botId, 'in_call_recording');
    await h.db.store.transition({ bookingId: id, from: 'bot_scheduled', to: 'human_present', reason: 'eligible', nowIso: iso(h.now()) });
    await armBridge(h.deps, (await h.db.store.getBooking(id))!, h.meta());
    const output = h.requests.filter((r) => r.op === 'output_media').at(-1)!;
    const url = (output.body as { camera: { config: { url: string } } }).camera.config.url;
    await h.db.claimTicket(url.slice(`${BRIDGE_PAGE_URL}#t=`.length).split('&')[0]!, iso(h.now()), BRIDGE_SOURCE);
    const session = h.db.addSession({ interview_round_id: booking.round_id, status: 'in_progress' });
    await h.db.bind(id, session.id as string, iso(h.now()));

    const deliver = (type: 'join' | 'leave', participantId: number, at = h.now()) => {
      const receiptId = fixtureId();
      const payload = {
        kind: 'recall_event', event_type: `participant_events.${type}`, recall_bot_id: botId, booking_id: id,
        occurred_at: iso(at), sub_code: null, participant: { id: participantId, is_host: false, is_bot: null },
        receipt_id: receiptId, source: 'recall',
      };
      h.db.enqueue({ payload, dedupKey: `r1-meet:receipt:${receiptId}`, maxAttempts: 5 });
      return () => r1MeetRecallEventDefinition.run(h.deps, r1MeetRecallEventDefinition.parse(payload)!, h.meta());
    };
    return Object.assign(w, { h, deliver });
  }

  it('a return that found no bridge is tried again until the room has it', async () => {
    const w = await call();
    await w.deliver('join', 101)();
    w.h.advance(30_000);
    await w.deliver('leave', 101)();
    w.h.advance(20_000);
    const back = w.deliver('join', 102);
    w.bridge = 'no_bridge';
    await expect(back()).rejects.toThrow();
    w.bridge = 'ok';
    await back();
    expect(w.pushed.at(-1)).toBe(`in:${w.h.now()}`);
  });

  it('a first join with no bridge, or a leave with no bridge, does not fail the job', async () => {
    const w = await call();
    w.bridge = 'no_bridge';
    await expect(w.deliver('join', 101)()).resolves.toBeDefined();
    w.h.advance(30_000);
    await expect(w.deliver('leave', 101)()).resolves.toBeDefined();
  });

  it('a second device keeps the candidate in when the first one leaves', async () => {
    const w = await call();
    await w.deliver('join', 101)();
    w.h.advance(10_000);
    await w.deliver('join', 102)();
    w.h.advance(10_000);
    await w.deliver('leave', 101)();
    expect(w.pushed.filter((value) => value.startsWith('left'))).toEqual([]);
    w.h.advance(10_000);
    await w.deliver('leave', 102)();
    expect(w.pushed.at(-1)).toBe(`left:${w.h.now()}`);
  });
});
