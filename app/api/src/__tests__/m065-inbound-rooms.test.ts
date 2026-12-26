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
  const ifOver = async (over: Partial<World>, ours = false) => {
    const t = world(over);
    void t.rooms.deleteRoomIfOver(ROOM, ours);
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
      expect(await ifOver({ inRoom }, true)).toBe(1);
    }
    expect(await ifOver({ list: { value: FAIL } })).toBe(0);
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
