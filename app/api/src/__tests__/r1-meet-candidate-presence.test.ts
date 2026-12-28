/**
 * The candidate left the Meet call (owner call 2026-12-28, fault 3): the API side
 * (lib/r1/meet/candidate-presence.ts).
 *
 * Pinned:
 *  - the replay of a call's join and leave rows in EVENT-TIME order, as a truth table: who is out, who is
 *    in, and silence whenever that is not clear;
 *  - the handler: the state goes to the session room's bridge participant in its own push, whatever the
 *    media and integrity switches say, only for a booking in its call with a session; the newest state
 *    is written again when a row landed meanwhile; a failed push fails the job (the queue retries) and a
 *    missing bridge does not; the job's own result word does not change.
 *
 * Fake data only.
 */
import { describe, expect, it } from 'vitest';
import { armBridge } from '../lib/r1/meet/arm.js';
import { ensureBot } from '../lib/r1/meet/bot-flow.js';
import {
  R1_MEET_CANDIDATE_ATTRIBUTE,
  r1MeetCandidatePresence,
  type R1MeetCandidatePresence,
} from '../lib/r1/meet/candidate-presence.js';
import { r1MeetRecallEventDefinition } from '../lib/r1/meet/event-handler.js';
import type { R1MeetParticipantEventRow } from '../lib/r1/meet/runtime-store.js';
import { BRIDGE_PAGE_URL, BRIDGE_SOURCE, createR1MeetHarness, fixtureId, type R1MeetHarness } from './support/r1-meet-harness.js';

const SEC = 1000;
const T0 = Date.parse('2030-01-01T10:00:00.000Z');
const iso = (ms: number): string => new Date(ms).toISOString();

type Event = [type: 'join' | 'leave', id: number | null, second: number | null, host?: boolean];
const BOT = 1;
const HOST = 7;

/** Events in DELIVERY order; the store hands them newest delivery first. */
function state(events: readonly Event[]): R1MeetCandidatePresence | null {
  const rows: R1MeetParticipantEventRow[] = events.map(([type, id, second, host]) => ({
    type, participantId: id, isBot: id === BOT, isHost: host ?? false, occurredAt: second === null ? null : iso(T0 + second * SEC),
  }));
  return r1MeetCandidatePresence(rows.reverse(), BOT);
}
const left = (second: number) => ({ state: 'left', atMs: T0 + second * SEC });
const present = (second: number) => ({ state: 'in', atMs: T0 + second * SEC });

describe('who is in the call, replayed in event-time order', () => {
  const table: ReadonlyArray<readonly [string, readonly Event[], ReturnType<typeof left> | null]> = [
    ['nobody yet', [['join', BOT, 0]], null],
    ['the candidate alone', [['join', BOT, 0], ['join', 5, 10]], present(10)],
    ['the candidate alone leaves', [['join', 5, 10], ['leave', 5, 60]], left(60)],
    ['the candidate leaves and the host stays', [['join', HOST, 5, true], ['join', 5, 10], ['leave', 5, 60]], left(60)],
    ['then the host leaves too: still the first leave', [['join', HOST, 5, true], ['join', 5, 10], ['leave', 5, 60], ['leave', HOST, 70, true]], left(60)],
    ['then only the host comes back', [['join', HOST, 5, true], ['join', 5, 10], ['leave', 5, 60], ['leave', HOST, 70, true], ['join', HOST, 80, true]], left(60)],
    ['the host leaves, the candidate stays', [['join', HOST, 5, true], ['join', 5, 10], ['leave', HOST, 60, true]], present(10)],
    ['the candidate comes back with a new id', [['join', 5, 10], ['leave', 5, 60], ['join', 6, 80]], present(80)],
    ['the only person is also the host (the owner testing): they are the candidate', [['join', HOST, 5, true], ['leave', HOST, 60, true]], left(60)],
    ['and they come back', [['join', HOST, 5, true], ['leave', HOST, 60, true], ['join', 8, 70, true]], present(70)],
    ['two guests: not clear who the candidate is', [['join', 5, 10], ['join', 6, 20]], null],
    ['one of two guests leaves: the other may be the candidate, never "left"', [['join', 5, 10], ['join', 6, 20], ['leave', 5, 60]], present(60)],
    ['both guests leave', [['join', 5, 10], ['join', 6, 20], ['leave', 5, 60], ['leave', 6, 61]], left(61)],
    ['a second device joins and leaves', [['join', 5, 10], ['join', 6, 20], ['leave', 6, 30]], present(30)],
    ['the leave is delivered before its join', [['leave', 5, 60], ['join', 5, 10]], left(60)],
    ['the rejoin is delivered before the leave', [['join', 5, 10], ['join', 6, 80], ['leave', 5, 60]], present(80)],
    ['a repeated leave changes nothing', [['join', 5, 10], ['leave', 5, 60], ['leave', 5, 75]], left(60)],
    ['a repeated join, then one leave', [['join', 5, 10], ['join', 5, 12], ['leave', 5, 60]], left(60)],
    ['a leave whose join never came: not clear', [['leave', 5, 60]], null],
    ['a row with no id says nothing', [['join', 5, 10], ['leave', null, 60]], present(10)],
    ['a leave with no time counts where it was delivered, but has no time to give', [['join', 5, 10], ['leave', 5, null]], null],
    ['an equal time: delivery order', [['join', 5, 10], ['leave', 5, 10]], left(10)],
  ];
  it.each(table)('%s', (_label, events, expected) => {
    expect(state(events)).toEqual(expected);
  });

  it('the bot itself is never the candidate', () => {
    expect(state([['join', BOT, 0], ['join', 5, 10], ['leave', 5, 60]])).toEqual(left(60));
    expect(state([['join', BOT, 0], ['leave', BOT, 60]])).toBeNull();
  });
});

// ── The handler ─────────────────────────────────────────────────────────────

interface World {
  readonly h: R1MeetHarness;
  readonly id: string;
  readonly botId: string;
  readonly sessionId: string;
  readonly pushes: Array<{ sessionId: string; attributes: Record<string, string> }>;
  answer: 'ok' | 'no_bridge' | 'fail';
  onPush: (() => void) | null;
}

async function world(env: NodeJS.ProcessEnv, options: { bind?: boolean } = {}): Promise<World> {
  let n = 0;
  const h = createR1MeetHarness({ env: { R1_MEET_VIDEO_ENABLED: 'off', ...env }, random: (bytes: number) => Buffer.alloc(bytes, ++n) });
  const w = { h, pushes: [] as World['pushes'], answer: 'ok' as World['answer'], onPush: null as World['onPush'] };
  (h.deps as { candidatePresence?: unknown }).candidatePresence = {
    async push(sessionId: string, attributes: Record<string, string>) {
      if (w.answer === 'fail') throw new Error('r1_meet_media_push_failed');
      if (w.answer === 'no_bridge') return 'no_bridge';
      w.pushes.push({ sessionId, attributes: { ...attributes } });
      const then = w.onPush;
      w.onPush = null;
      then?.();
      return 'ok';
    },
  };
  const created = await h.createBooking({ startAt: iso(h.now() + 60 * SEC) });
  expect(await ensureBot(h.deps, created.bookingId, h.meta())).toMatchObject({ code: 'bot_scheduled' });
  const row = h.db.booking(created.bookingId)!;
  const id = row.id as string;
  const botId = row.recall_bot_id as string;
  h.recall.markDispatched(botId);
  h.recall.setStatus(botId, 'in_call_recording');
  await h.db.store.transition({ bookingId: id, from: 'bot_scheduled', to: 'human_present', reason: 'eligible', nowIso: iso(h.now()) });
  expect(await armBridge(h.deps, (await h.db.store.getBooking(id))!, h.meta())).toMatchObject({ code: 'armed' });
  const output = h.requests.filter((r) => r.op === 'output_media').at(-1)!;
  const url = (output.body as { camera: { config: { url: string } } }).camera.config.url;
  let sessionId = '';
  if (options.bind !== false) {
    await h.db.claimTicket(url.slice(`${BRIDGE_PAGE_URL}#t=`.length).split('&')[0]!, iso(h.now()), BRIDGE_SOURCE);
    const session = h.db.addSession({ interview_round_id: row.round_id, status: 'in_progress' });
    await h.db.bind(id, session.id as string, iso(h.now()));
    sessionId = session.id as string;
  }
  h.logs.length = 0;
  return Object.assign(w, { id, botId, sessionId }) as World;
}

function row(w: World, type: 'join' | 'leave', participantId: number, at: number = w.h.now(), isHost = false) {
  const receiptId = fixtureId();
  const payload = {
    kind: 'recall_event', event_type: `participant_events.${type}`, recall_bot_id: w.botId, booking_id: w.id,
    occurred_at: iso(at), sub_code: null, participant: { id: participantId, is_host: isHost, is_bot: null },
    receipt_id: receiptId, source: 'recall',
  };
  w.h.db.enqueue({ payload, dedupKey: `r1-meet:receipt:${receiptId}`, maxAttempts: 5 });
  return payload;
}
const run = (w: World, payload: Record<string, unknown>) =>
  r1MeetRecallEventDefinition.run(w.h.deps, r1MeetRecallEventDefinition.parse(payload)!, w.h.meta());
const values = (w: World) => w.pushes.map((push) => push.attributes);

describe('a join or a leave of a call in progress', () => {
  for (const [label, env] of [
    ['every switch off', { R1_MEET_MEDIA_REQUIRED: 'off', R1_MEET_INTEGRITY: 'off' }],
    ['media required', { R1_MEET_MEDIA_REQUIRED: 'on', R1_MEET_INTEGRITY: 'off' }],
  ] as const) {
    it(`pushes in, left and in again, each alone and with its own time (${label})`, async () => {
      const w = await world(env);
      const joined = w.h.now();
      await run(w, row(w, 'join', 101));
      w.h.advance(60 * SEC);
      const gone = w.h.now();
      expect(await run(w, row(w, 'leave', 101))).toMatchObject({ outcome: 'done', receipt: 'ignored', code: 'participant_left' });
      w.h.advance(20 * SEC);
      await run(w, row(w, 'join', 102));
      expect(values(w)).toEqual([
        { [R1_MEET_CANDIDATE_ATTRIBUTE]: `in:${joined}` },
        { [R1_MEET_CANDIDATE_ATTRIBUTE]: `left:${gone}` },
        { [R1_MEET_CANDIDATE_ATTRIBUTE]: `in:${w.h.now()}` },
      ]);
      expect(w.pushes.every((push) => push.sessionId === w.sessionId)).toBe(true);
      expect(w.h.db.booking(w.id)!.status).toBe('in_call');
      expect(JSON.stringify(w.h.logs)).not.toContain(w.sessionId);
    });
  }

  it('stays silent when it is not clear, and before the call has a session', async () => {
    const w = await world({});
    await run(w, row(w, 'join', 101));
    w.pushes.length = 0;
    await run(w, row(w, 'join', 102));
    expect(w.pushes).toEqual([]);
    const early = await world({}, { bind: false });
    row(early, 'join', 101);
    expect(await run(early, row(early, 'leave', 101))).toMatchObject({ code: 'participant_left' });
    expect(early.pushes).toEqual([]);
  });

  it('writes the newest state again when a row lands between the read and the write', async () => {
    const w = await world({});
    await run(w, row(w, 'join', 101));
    w.pushes.length = 0;
    w.h.advance(30 * SEC);
    w.onPush = () => { row(w, 'join', 102, w.h.now() + SEC); };
    await run(w, row(w, 'leave', 101));
    expect(values(w).map((value) => value[R1_MEET_CANDIDATE_ATTRIBUTE]!.split(':')[0])).toEqual(['left', 'in']);
  });

  it('a failed push fails the job, and its retry writes the same state; a missing bridge does not', async () => {
    const w = await world({});
    await run(w, row(w, 'join', 101));
    w.pushes.length = 0;
    w.h.advance(30 * SEC);
    const leave = row(w, 'leave', 101);
    const at = w.h.now();
    w.answer = 'fail';
    await expect(run(w, leave)).rejects.toThrow('r1_meet_media_push_failed');
    w.answer = 'ok';
    expect(await run(w, leave)).toMatchObject({ code: 'participant_left' });
    expect(values(w)).toEqual([{ [R1_MEET_CANDIDATE_ATTRIBUTE]: `left:${at}` }]);
    w.answer = 'no_bridge';
    expect(await run(w, leave)).toMatchObject({ code: 'participant_left' });
  });
});
