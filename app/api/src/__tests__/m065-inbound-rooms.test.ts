/** Rooms of inbound calls: which ones are taken away, and which are never touched. */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createRoomAdmin } from '../integrations/livekit-phone-inbound/bridge/clients.js';
import type { ListedRoom, MayHold, OrphanRow } from '../integrations/livekit-phone-inbound/bridge/room.js';
import { sessionOfRoom } from '../integrations/livekit-phone-inbound/bridge/room.js';
import { NOW } from './support/plivo-callback-cases.js';
import { agent, callerLeg, FAIL, NEVER, ROOM, SESSION, world, type World } from './support/inbound-world.js';

const sdk = vi.hoisted(() => ({ list: vi.fn(), del: vi.fn() }));
vi.mock('livekit-server-sdk', () => ({ RoomServiceClient: class { listRooms = sdk.list; deleteRoom = sdk.del; } }));

beforeEach(() => { vi.useFakeTimers({ now: NOW }); });
afterEach(() => { vi.useRealTimers(); });

const room = (over: Partial<ListedRoom> = {}): ListedRoom => ({ name: ROOM, createdAtMs: NOW.getTime() - 200_000, participants: 1, ...over });
const row = (over: Partial<OrphanRow> = {}, endedSecondsAgo = 91): OrphanRow => ({
  sessionId: SESSION, found: true, kind: 'inbound', state: 'abandoned', endedAt: new Date(NOW.getTime() - endedSecondsAgo * 1_000).toISOString(), ...over,
});
async function sweep(over: Partial<World>) {
  vi.setSystemTime(NOW);
  const t = world({ list: { ms: 0 }, rooms: [room()], inRoom: [callerLeg], orphans: { ms: 0, value: [row()] }, deleting: { ms: 0 }, ...over });
  let done = false;
  void t.rooms.sweepLeftLegs().then(() => { done = true; });
  await vi.advanceTimersByTimeAsync(20_000);
  expect(done).toBe(true);
  return { ...t, deleted: t.did('delete').map((l) => l.with) };
}

describe('the look at the rooms', () => {
  it('a caller who is alone goes 15 seconds after the end of an inbound call', async () => {
    const t = await sweep({ orphans: { ms: 0, value: [row({}, 16)] } });
    expect(t.deleted).toEqual([ROOM]);
    expect(t.notes).toEqual(['phone_inbound_orphan_room_deleted']);
    expect((await sweep({ orphans: { ms: 0, value: [row({}, 14)] } })).deleted).toEqual([]);
    // The recorder is not company.
    expect((await sweep({ inRoom: [callerLeg, { identity: 'EG_x', kind: 2 }] })).deleted).toEqual([ROOM]);
  });
  it('a room with a bot in it stays, however long ago the call ended; so does one with somebody else in it', async () => {
    for (const other of [agent('a'), agent('a', null), { identity: 'sip-y', kind: 3 }, { identity: 'person', kind: 0 }]) {
      const t = await sweep({ inRoom: [callerLeg, other], orphans: { ms: 0, value: [row({}, 9_999)] } });
      expect([t.deleted, t.notes]).toEqual([[], ['phone_inbound_orphan_sip_leg']]);
    }
  });
  const LIVE = ['admitted', 'ringing', 'answered_unclassified', 'human', 'machine'];
  /** Two looks, so many seconds apart; `between` changes the world in the meantime. */
  async function twice(over: Partial<World>, seconds: number, between: (w: World) => void = () => {}) {
    const t = await sweep(over);
    vi.setSystemTime(NOW.getTime() + seconds * 1_000);
    between(t.w);
    void t.rooms.sweepLeftLegs();
    await vi.advanceTimersByTimeAsync(20_000);
    return { first: t.deleted, all: t.did('delete').map((l) => l.with), notes: t.notes };
  }
  it('a live call with the bot in it is never touched, and is not in the log', async () => {
    for (const state of LIVE) {
      const t = await twice({ orphans: { ms: 0, value: [row({ state, endedAt: null })] }, inRoom: [callerLeg, agent('a')] }, 60);
      expect([t.all, t.notes]).toEqual([[], []]);
    }
  });
  it('a live inbound call whose caller is alone: the bot is lost, so the room goes once they were alone for 15 seconds', async () => {
    for (const state of LIVE) {
      const live = { orphans: { ms: 0, value: [row({ state, endedAt: null })] } };
      const t = await twice(live, 60);
      expect([t.first, t.all, t.notes]).toEqual([[], [ROOM], ['phone_inbound_bot_lost']]);
      expect((await twice(live, 14)).all).toEqual([]);
      // The bot was back at the second look; or it is an outbound call, whose bot may come after the person.
      expect((await twice(live, 60, (w) => { w.inRoom = [callerLeg, agent('a')]; })).all).toEqual([]);
      const outbound = await twice({ orphans: { ms: 0, value: [row({ state, endedAt: null, kind: 'outbound' })] } }, 60);
      expect([outbound.all, outbound.notes]).toEqual([[], []]);
    }
  });
  it('an outbound call, an unknown session or a row without an end: only a line in the log', async () => {
    for (const value of [[row({ kind: 'outbound' })], [row({ kind: null })], [row({ found: false })], [], [row({ endedAt: null })], [row({ endedAt: 'x' })], [row({ state: null })]]) {
      const t = await sweep({ orphans: { ms: 0, value } });
      expect([t.deleted, t.notes]).toEqual([[], ['phone_inbound_orphan_sip_leg']]);
    }
  });
  it('rooms that are not looked at: other names, young ones, empty ones, unknown age, no caller inside', async () => {
    for (const rooms of [
      [room({ name: `phone-info-${SESSION}` })], [room({ name: `r1-${SESSION}` })], [room({ name: `${ROOM}x` })],
      [room({ createdAtMs: NOW.getTime() - 60_000 })], [room({ createdAtMs: Number.NaN })], [room({ participants: 0 })],
    ]) {
      expect((await sweep({ rooms })).did('orphans')).toEqual([]);
    }
    expect((await sweep({ inRoom: [agent('a'), { identity: 'person', kind: 0 }] })).did('orphans')).toEqual([]);
  });
  it('our bot alone, and the inbound call ended before a word: the room goes 15 seconds after the end; any other bot stays', async () => {
    const only = { inRoom: [agent('a'), { identity: 'EG_x', kind: 2 }] };
    const t = await sweep({ ...only, orphans: { ms: 0, value: [row({}, 16)] } });
    expect([t.deleted, t.notes]).toEqual([[ROOM], ['phone_inbound_orphan_room_deleted']]);
    for (const value of [
      [row({}, 14)], [row({ endedAt: null })], [row({ endedAt: 'x' })], [row({ kind: 'outbound' })], [row({ found: false })], [],
      ...['completed', 'human', 'admitted', null].map((state) => [row({ state })]),
    ]) {
      const kept = await sweep({ ...only, orphans: { ms: 0, value } });
      expect([kept.deleted, kept.notes]).toEqual([[], []]);
    }
  });
  it('a question that fails or hangs: everything stays', async () => {
    for (const bad of [{ value: FAIL }, { value: NEVER }] as const) {
      expect((await sweep({ list: bad })).deleted).toEqual([]);
      const t = await sweep({ orphans: bad });
      expect([t.deleted, t.notes]).toEqual([[], ['phone_inbound_orphan_read_failed']]);
    }
  });
});

describe('taking one room away', () => {
  const ifOver = async (over: Partial<World>, mayHold: MayHold = 'nobody') => {
    const t = world(over);
    void t.rooms.deleteRoomIfOver(ROOM, mayHold);
    await vi.advanceTimersByTimeAsync(20_000);
    return t.did('delete').length;
  };
  it('some time later it goes only when the newest attempt is an inbound one that is over', async () => {
    expect(await ifOver({})).toBe(1);
    for (const r of [row({ state: 'human' }), row({ kind: 'outbound' }), row({ found: false }), row({ state: null })]) {
      expect(await ifOver({ orphans: { value: [r] } })).toBe(0);
    }
    expect(await ifOver({ orphans: { value: FAIL } })).toBe(0);
    expect(await ifOver({ orphans: { value: NEVER } })).toBe(0);
    // Somebody in it: only when we know that it was empty before our own bot came.
    for (const inRoom of [[agent('a')], [callerLeg]]) {
      expect(await ifOver({ inRoom })).toBe(0);
      expect(await ifOver({ inRoom }, 'anybody')).toBe(1);
    }
    expect(await ifOver({ list: { value: FAIL } })).toBe(0);
    expect(await ifOver({ list: { value: FAIL } }, 'bots')).toBe(0);
    expect(await ifOver({ inRoom: [agent('a')] }, 'bots')).toBe(1);
  });
  it('the same person rings again while the room is read: the room of the new call stays', async () => {
    for (const [mayHold, inRoom] of [['nobody', []], ['bots', [agent('a')]]] as Array<[MayHold, World['inRoom']]>) {
      const t = world({ inRoom, list: { ms: 500 } });
      void t.rooms.deleteRoomIfOver(ROOM, mayHold);
      await vi.advanceTimersByTimeAsync(300);
      t.w.orphans = { value: [row({ state: 'admitted', endedAt: null })] };
      await vi.advanceTimersByTimeAsync(20_000);
      expect([t.did('orphans').length, t.did('delete')]).toEqual([1, []]);
    }
  });
  it('only a phone room of a session, and a delete that fails or hangs is one line', async () => {
    const t = world({ deleting: { value: FAIL } });
    for (const name of ['', 'x', `phone-info-${SESSION}`, `${ROOM} `]) {
      expect(sessionOfRoom(name)).toBeNull();
      await t.rooms.deleteRoom(name);
    }
    expect(t.log).toEqual([]);
    void t.rooms.deleteRoom(ROOM);
    await vi.advanceTimersByTimeAsync(10);
    expect(t.notes).toEqual(['phone_inbound_room_delete_failed']);
    const slow = world({ deleting: { value: NEVER } });
    void slow.rooms.deleteRoom(ROOM);
    await vi.advanceTimersByTimeAsync(3_000);
    expect(slow.notes).toEqual(['phone_inbound_room_delete_failed']);
  });
  it('a room that is gone already is fine', async () => {
    const t = world();
    const gone = Object.assign(new Error('x'), { code: 'not_found' });
    t.w.deleting = { value: undefined };
    const { createInboundRooms } = await import('../integrations/livekit-phone-inbound/bridge/room.js');
    const notes: string[] = [];
    const rooms = createInboundRooms({
      admin: { listRooms: async () => [], deleteRoom: async () => { throw gone; } }, note: (c: string) => notes.push(c),
    } as never);
    await rooms.deleteRoom(ROOM);
    expect(notes).toEqual([]);
  });
});

it('the SDK\'s rooms: seconds as a bigint become milliseconds; a missing time is unknown, not old', async () => {
  vi.useRealTimers();
  sdk.list.mockResolvedValue([{ name: ROOM, creationTime: 1_700_000_000n, numParticipants: 2 }, {}]);
  sdk.del.mockResolvedValue(undefined);
  const admin = createRoomAdmin({ url: 'https://x.test', apiKey: 'k', apiSecret: 's' });
  await admin.warm();
  expect(await admin.listRooms()).toEqual([
    { name: ROOM, createdAtMs: 1_700_000_000_000, participants: 2 }, { name: '', createdAtMs: Number.NaN, participants: 0 },
  ]);
  await admin.deleteRoom(ROOM);
  expect(sdk.del).toHaveBeenCalledWith(ROOM);
});
