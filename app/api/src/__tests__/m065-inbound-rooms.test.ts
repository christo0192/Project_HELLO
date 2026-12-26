/** Rooms of inbound calls: which ones are taken away, and which are never touched. */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createRoomAdmin } from '../integrations/livekit-phone-inbound/bridge/clients.js';
import type { ListedRoom, OrphanRow } from '../integrations/livekit-phone-inbound/bridge/room.js';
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
  it('the room of an inbound call that ended more than 90 seconds ago goes when a caller is still in it', async () => {
    const t = await sweep({});
    expect(t.deleted).toEqual([ROOM]);
    expect(t.notes).toEqual(['phone_inbound_orphan_room_deleted']);
    expect((await sweep({ orphans: { ms: 0, value: [row({}, 89)] } })).deleted).toEqual([]);
  });
  it('a live call is never touched, and is not in the log', async () => {
    for (const state of ['admitted', 'ringing', 'answered_unclassified', 'human', 'machine']) {
      const t = await sweep({ orphans: { ms: 0, value: [row({ state, endedAt: null })] } });
      expect([t.deleted, t.notes]).toEqual([[], []]);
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
    expect((await sweep({ inRoom: [agent('a')] })).did('orphans')).toEqual([]);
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
  const ifOver = async (over: Partial<World>) => {
    const t = world(over);
    void t.rooms.deleteRoomIfOver(ROOM);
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
