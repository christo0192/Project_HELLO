/**
 * Independent tests of the inbound bridge, written from the specification: the API process is replaced while
 * a call is on, and the provider asks for the answer again when the database is in trouble.
 * Green only when the faults found at d2e3a35c7 are mended.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { answerFields, heard, newId, useClock, World, type Fault } from './support/bridge-indep/world.js';

const BOT = 4;
const SIP = 3;
// The clock of the tests is not real; a busy computer may need long for one with many requests.
vi.setConfig({ testTimeout: 60_000 });
let w: World;
beforeEach(() => {
  useClock();
  vi.spyOn(process.stdout, 'write').mockImplementation(() => true);
  for (const k of ['warn', 'error', 'log'] as const) vi.spyOn(console, k).mockImplementation(() => {});
});
afterEach(async () => {
  vi.useRealTimers();
  await w?.stop();
  vi.restoreAllMocks();
});

/** The bridge answer was given; `talking`: the caller is in the room and the bot has spoken. */
async function bridged(talking: boolean): Promise<{ call: string; room: string }> {
  w = new World();
  await w.start();
  const call = newId();
  expect(heard(await w.ask('answer', answerFields(call)))).toBe('bridge');
  const room = `phone-${w.db.sessionOf(call)}`;
  if (talking) {
    w.voice.add(room, { identity: 'sip_0d68f6ea', kind: SIP });
    Object.assign(w.db.attemptOf(call), { state: 'human', answeredAt: Date.now() });
    await w.run(7_000, 250);
  }
  return { call, room };
}
/** A new process: nothing of the old one goes on, neither its memory nor its timers. */
async function restart(): Promise<void> {
  const next = w.twin();
  await w.stop();
  vi.clearAllTimers();
  await next.start();
  w = next;
}
const people = (room: string): number => w.voice.rooms.get(room)?.people.length ?? 0;
const sweeps = async (n: number): Promise<void> => {
  for (let i = 0; i < n; i += 1) {
    const p = w.rooms.sweepLeftLegs();
    await w.run(60_000, 1_000);
    await p;
  }
};
/** The attempt is closed once, the server is free, and nobody is left in a room, the bot neither. */
function allClosed(call: string): void {
  expect({ ends: w.db.attemptOf(call).ends.length, holder: w.server.holder, rooms: [...w.voice.rooms.keys()] })
    .toEqual({ ends: 1, holder: null, rooms: [] });
  expect(w.server.returned).toEqual(w.server.claims);
}

describe('the API is started again while a call is on', () => {
  it('then the caller hangs up before a first word: the room is closed too', async () => {
    const { call, room } = await bridged(false);
    await restart();
    w.voice.leave(room, SIP);
    await w.ask('hangup', { CallUUID: call });
    await w.settle(90_000);
    await sweeps(3);
    allClosed(call);
  });
  it('then the caller hangs up after a first word: the bot closes this one itself, it is not called abandoned', async () => {
    const { call, room } = await bridged(true);
    await restart();
    w.voice.leave(room, SIP);
    await w.ask('hangup', { CallUUID: call });
    await w.settle();
    expect(w.db.attemptOf(call)).toMatchObject({ state: 'human', ends: [] });
  });
  it.each(['hangup', 'inbound-dial-result'])('then both ends of the call are told, %s first: closed once', async (first) => {
    const { call, room } = await bridged(false);
    await restart();
    w.voice.leave(room, SIP);
    for (const route of first === 'hangup' ? ['hangup', 'inbound-dial-result'] : ['inbound-dial-result', 'hangup']) await w.ask(route, { CallUUID: call });
    await w.settle(90_000);
    await sweeps(3);
    allClosed(call);
  });
  it('a talk that goes on is left alone, and its end is a plain hang-up', async () => {
    const { call, room } = await bridged(true);
    await restart();
    await sweeps(4);
    expect({ deleted: w.voice.deleted, people: people(room), ends: w.db.attemptOf(call).ends }).toEqual({ deleted: [], people: 2, ends: [] });
    expect((await w.ask('inbound-dial-result', { CallUUID: call, DialStatus: 'completed' })).body).toBe('<Response><Hangup/></Response>');
  });
  it('then the bot dies: the caller is not left in silence for good', async () => {
    const { room } = await bridged(true);
    await restart();
    w.voice.leave(room, BOT);
    await sweeps(4);
    expect(people(room)).toBe(0);
  });
  it('the hang-up of another call does not touch the room of this one', async () => {
    const { call, room } = await bridged(true);
    await restart();
    await w.ask('hangup', { CallUUID: newId() });
    await w.settle();
    expect({ people: people(room), deleted: w.voice.deleted, ends: w.db.attemptOf(call).ends }).toEqual({ people: 2, deleted: [], ends: [] });
  });
});

describe('the answer is asked for again when the call is already bridged', () => {
  const troubles: [string, Fault][] = [
    ['hangs', { hang: true }],
    ['is 2.5 s late', { late: 2_500 }],
    ['answers 2.5 s late', { replyLate: 2_500 }],
    ['fails', { fail: true }],
    ['throws', { throws: true }],
  ];
  it.each(troubles)('the database %s: the live call is not ended, and the answer is the same', async (_n, fault) => {
    const { call, room } = await bridged(false);
    w.faults.set('phone_inbound_answer', fault);
    const again = await w.ask('answer', answerFields(call));
    await w.settle();
    expect({ again: heard(again), ends: w.db.attemptOf(call).ends, bot: people(room), deleted: w.voice.deleted, holder: w.server.holder })
      .toEqual({ again: 'bridge', ends: [], bot: 1, deleted: [], holder: call });
    expect(again.afterMs).toBeLessThanOrEqual(5_500);
  });
  it.each(troubles)('the same on a process that knows nothing of the call, the database %s: the live call is not ended', async (_n, fault) => {
    const { call, room } = await bridged(false);
    await restart();
    w.faults.set('phone_inbound_answer', fault);
    const again = await w.ask('answer', answerFields(call));
    await w.settle();
    expect({ ends: w.db.attemptOf(call).ends, bot: people(room), deleted: w.voice.deleted, holder: w.server.holder })
      .toEqual({ ends: [], bot: 1, deleted: [], holder: call });
    expect(['bridge', 'recorded']).toContain(heard(again));
    expect(again.afterMs).toBeLessThanOrEqual(5_500);
  });
});
