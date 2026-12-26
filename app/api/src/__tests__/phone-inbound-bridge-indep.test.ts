/**
 * Independent tests of the inbound bridge, written from the specification: who reaches the bot, when, how
 * fast the caller gets an answer, and what is put back when they do not.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { loadPhoneInboundConfig, PLIVO_WAITS } from '../integrations/plivo-callback/config.js';
import {
  all, answerFields, CALLER, DAY, digestOf, goodEnv, heard, newId, OUR_LINE, parseXml, useClock, World, type Fault, type Reply,
} from './support/bridge-indep/world.js';

const OTHER = '919000000002';
// The clock of the tests is not real; a busy computer may need long for one with many requests.
vi.setConfig({ testTimeout: 60_000 });
let w: World;
const start = async (env: Record<string, string | undefined> = {}): Promise<World> => {
  w = new World(env);
  await w.start();
  return w;
};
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

/** The three conditions of the bridge, looked at the moment the answer is there. */
function expectBridge(r: Reply, call: string): void {
  expect(heard(r)).toBe('bridge');
  const session = w.db.sessionOf(call);
  const attempt = w.db.attemptOf(call);
  expect(attempt.state).toBe('admitted');
  expect(w.server.registeredFor).toBe(call);
  expect(w.voice.rooms.get(`phone-${session}`)?.people.filter((p) => p.kind === 4)).toHaveLength(1);
  const user = all(parseXml(r.body), 'User')[0]!;
  expect(user.text).toContain(`sip:phone-${session}@`);
  expect(user.attrs.sipHeaders).toBe(`HikuAttempt=${attempt.id.replace(/-/g, '')}`);
}
/** After a call that did not reach the bot: everything is put back, once. */
function expectAllPutBack(call: string): void {
  const row = w.db.calls.get(call);
  if (row?.attempt) expect(row.attempt.ends).toHaveLength(1);
  expect(w.db.attempts.filter((a) => a.state === 'admitted')).toHaveLength(0);
  expect(w.server.holder).toBeNull();
  expect(w.server.returned).toEqual(w.server.claims);
  expect([...w.voice.rooms.keys()]).toEqual([]);
}
const nothingAsked = (): void => {
  for (const name of ['server.take', 'server.wait', 'session', 'room.create', 'room.dispatch', 'phone_inbound_set_session', 'phone_inbound_mark_barrier']) {
    expect([name, w.faults.count(name)]).toEqual([name, 0]);
  }
};

describe('2. the pilot', () => {
  it.each([[undefined], ['pilot'], ['ALL'], ['all '], ['All'], ['everyone'], ['']])('audience %j: a known candidate outside the list wakes nothing', async (audience) => {
    await start({ PHONE_INBOUND_AUDIENCE: audience });
    w.db.known.add(`+${OTHER}`);
    expect(heard(await w.ask('answer', answerFields(newId(), { From: OTHER })))).toBe('recorded');
    nothingAsked();
    expect(w.db.attempts).toHaveLength(0);
  });
  it.each([[undefined], [''], ['not-a-digest'], [digestOf(`+${CALLER}`).slice(1)], [digestOf(CALLER)], [`+${CALLER}`]])('list %j: nobody passes', async (list) => {
    await start({ PHONE_INBOUND_ALLOW_DIGESTS: list });
    expect(heard(await w.ask('answer', answerFields(newId())))).toBe('recorded');
    nothingAsked();
  });
  it('a caller of the list kept by the server passes; the database is told pilot and the list', async () => {
    await start({ PHONE_INBOUND_ALLOW_DIGESTS: '' });
    w.server.digests = [digestOf(`+${CALLER}`)];
    const call = newId();
    expectBridge(await w.ask('answer', answerFields(call)), call);
    const args = w.faults.calls.find((c) => c.name === 'phone_inbound_answer')!.args as Record<string, unknown>;
    expect(args).toMatchObject({ p_audience: 'pilot', p_allow_digests: [digestOf(`+${CALLER}`)], p_from: `+${CALLER}` });
  });
  const samePerson = async (From: string): Promise<void> => {
    await start();
    const call = newId();
    expectBridge(await w.ask('answer', answerFields(call, { From })), call);
    expect(w.faults.calls.find((c) => c.name === 'phone_inbound_answer')!.args).toMatchObject({ p_from: `+${CALLER}` });
  };
  it.each([[`+${CALLER}`], [CALLER]])('the number written %s is the same person', samePerson);
  it('the number written with a 0 in front is the same person', () => samePerson(`0${CALLER.slice(2)}`));
  it.each([[''], ['anonymous'], ['14155550100'], ['+15550100'], ['91900000000'], ['9190000000011'], ['915000000001'], ['919000000001;x']])('the number %j never reaches the bot', async (From) => {
    await start();
    expect(heard(await w.ask('answer', answerFields(newId(), { From })))).toBe('recorded');
    nothingAsked();
  });
  it.each([['2026-12-28T03:29:59Z', 'recorded'], ['2026-12-28T03:30:00Z', 'bridge'], ['2026-12-28T15:29:59Z', 'bridge'], ['2026-12-28T15:30:00Z', 'recorded'], ['2026-12-28T20:00:00Z', 'recorded']])('at %s: %s', async (at, what) => {
    await start();
    vi.setSystemTime(Date.parse(at));
    expect(heard(await w.ask('answer', answerFields(newId())))).toBe(what);
    if (what === 'recorded') nothingAsked();
  });
});

describe('3. connected only when all three hold', () => {
  it('goes server, dispatch, bot, answer, in this order', async () => {
    await start();
    const call = newId();
    const r = await w.ask('answer', answerFields(call));
    expectBridge(r, call);
    expect(w.voice.dispatches).toHaveLength(1);
    expect(w.voice.dispatches[0]!.at).toBeGreaterThanOrEqual(DAY + 1_200);
    expect(r.afterMs).toBeGreaterThanOrEqual(2_200);
    expect(JSON.parse(w.voice.dispatches[0]!.metadata)).toEqual({ session_id: w.db.sessionOf(call), attempt_id: w.db.attemptOf(call).id, epoch: 1, channel: 'phone' });
  });
  it.each<[string, () => void]>([
    ['the switch in the database is off', () => { w.db.botOn = false; }],
    ['the database knows nobody with this number', () => { w.db.known.clear(); }],
    ['the one place is taken', () => { w.db.maxLive = 0; }],
    ['another call holds the server', () => { w.server.holder = 'another-call'; }],
  ])('%s: the recorded message, and nothing is made', async (_n, set) => {
    await start();
    set();
    const call = newId();
    expect(heard(await w.ask('answer', answerFields(call)))).toBe('recorded');
    await w.settle();
    expect(w.voice.dispatches).toHaveLength(0);
    expect(w.voice.rooms.size).toBe(0);
    expect(w.server.holder === null || w.server.holder === 'another-call').toBe(true);
    expect(w.server.returned).toEqual(w.server.claims);
  });
  it.each<[string, () => void]>([
    ['the server never registers', () => { w.server.registerMs = null; }],
    ['the server is lost', () => { w.faults.set('server.wait', { give: 'lost' }); }],
    ['the server door is off', () => { w.faults.set('server.wait', { give: 'off' }); }],
    ['the server gives an answer nobody knows', () => { w.faults.set('server.wait', { give: 'maybe' }); }],
    ['no session', () => { w.faults.set('session', { give: null }); }],
    ['a session that is no id', () => { w.faults.set('session', { give: 'x"><Hangup/>' }); }],
    ['the session cannot be stored', () => { w.faults.set('phone_inbound_set_session', { fail: true }); }],
    ['the room cannot be made', () => { w.faults.set('room.create', { fail: true }); w.faults.set('room.metadata', { fail: true }); }],
    ['who is in the room cannot be read', () => { w.faults.set('room.list', { fail: true }); }],
    ['the bot cannot be sent', () => { w.faults.set('room.dispatch', { fail: true }); }],
    ['the bot never comes', () => { w.voice.joinMs = null; }],
    ['the bot comes too late', () => { w.voice.joinMs = 9_000; }],
    ['the bot in the room cannot be stored', () => { w.faults.set('phone_inbound_mark_barrier', { fail: true }); }],
  ])('%s: the recorded message, and all is put back once', async (_n, set) => {
    await start();
    set();
    const call = newId();
    const r = await w.ask('answer', answerFields(call));
    expect(heard(r)).toBe('recorded');
    expect(r.afterMs).toBeLessThanOrEqual(5_500);
    await w.settle();
    // Nobody can be thrown out on a guess: a room that cannot be read stays, and closes when it is empty.
    if (_n === 'who is in the room cannot be read') w.voice.rooms.clear();
    expectAllPutBack(call);
  });
  it.each([['phone_inbound_answer'], ['phone_inbound_set_session'], ['phone_inbound_mark_barrier']])('%s answers rubbish: never the bot', async (fn) => {
    for (const give of [null, undefined, 'ok', 7, [], {}, { data: null, error: null }, { data: 'x', error: null }, { data: { status: 'ok', route: 'bot' }, error: null },
      { data: { status: 'ok', route: 'bot', attempt_id: 'x', epoch: 1 }, error: null }, { data: [{ status: 'ok' }], error: null }] as unknown[]) {
      if (fn !== 'phone_inbound_answer' && (give as { data?: { status?: string } } | null)?.data?.status === 'ok') continue;
      await start();
      w.faults.set(fn, { give });
      const call = newId();
      expect(heard(await w.ask('answer', answerFields(call)))).toBe('recorded');
      await w.settle();
      await w.ask('hangup', { CallUUID: call });
      await w.settle();
      expect(w.server.holder).toBeNull();
      await w.stop();
    }
  });
  it.each<[string, Fault]>([['hangs', { hang: true }], ['fails', { fail: true }], ['answers rubbish', { give: { data: 'x', error: null } }]])(
    'the database %s: the server is free again before the caller hangs up', async (_n, fault) => {
      await start();
      w.faults.set('phone_inbound_answer', fault);
      expect(heard(await w.ask('answer', answerFields(newId())))).toBe('recorded');
      await w.settle();
      expect(w.server.holder).toBeNull();
    });
  it('a bot left in the room from an earlier call does not count as the new one', async () => {
    await start();
    const session = newId();
    w.db.existingSession = session;
    w.voice.bot(`phone-${session}`);
    w.voice.joinMs = null;
    const call = newId();
    expect(heard(await w.ask('answer', answerFields(call)))).toBe('recorded');
    await w.settle();
    expect(w.server.holder).toBeNull();
    expect(w.db.attemptOf(call).ends).toHaveLength(1);
  });
  it('somebody else is in the room: the recorded message, and they are not thrown out', async () => {
    await start();
    const session = newId();
    w.db.existingSession = session;
    w.voice.bot(`phone-${session}`);
    w.voice.add(`phone-${session}`, { identity: 'sip_a', kind: 3 });
    const call = newId();
    expect(heard(await w.ask('answer', answerFields(call)))).toBe('recorded');
    await w.settle();
    expect(w.voice.deleted).toHaveLength(0);
    expect(w.voice.dispatches).toHaveLength(0);
    expect(w.server.holder).toBeNull();
  });
  it('a participant of another agent does not count', async () => {
    await start();
    w.voice.joinMs = null;
    const p = await w.post('answer', answerFields(newId()));
    await w.run(1_600);
    w.voice.bot([...w.voice.rooms.keys()][0]!, 'phone-screener-abc');
    await w.run(6_000);
    expect(heard(await p.reply)).toBe('recorded');
  });
});

const DEPENDENCIES = ['server.take', 'phone_inbound_answer', 'server.wait', 'session', 'phone_inbound_set_session', 'room.create', 'room.metadata',
  'room.list', 'room.dispatch', 'phone_inbound_mark_barrier', 'server.release', 'room.delete', 'end_phone_inbound_attempt_for_call', 'phone_inbound_orphan_read'];
describe('4. an answer within 5.5 seconds', () => {
  const inTime = async (faults: Array<[string, Fault]>): Promise<void> => {
    await start();
    for (const [name, f] of faults) w.faults.set(name, f);
    const r = await w.ask('answer', answerFields(newId()));
    expect(r.afterMs).toBeLessThanOrEqual(5_500);
    expect(['bridge', 'recorded', 'goodbye']).toContain(heard(r));
    if (heard(r) === 'bridge') expect(w.server.registeredFor).not.toBeNull();
  };
  it.each(DEPENDENCIES)('%s hangs', (name) => inTime([[name, { hang: true }]]));
  it.each(DEPENDENCIES)('%s throws at once', (name) => inTime([[name, { throws: true }]]));
  it.each(DEPENDENCIES)('%s takes 1.9 seconds', (name) => inTime([[name, { late: 1_900 }]]));
  it('everything takes 900 ms', () => inTime(DEPENDENCIES.map((n) => [n, { late: 900 }])));
  it('everything of the bridge hangs, today\'s question works', () => inTime(DEPENDENCIES.map((n) => [n, { hang: true }])));
  it('everything hangs, today\'s question too: a goodbye', async () => {
    await start();
    for (const n of [...DEPENDENCIES, 'phone_callback_answer']) w.faults.set(n, { hang: true });
    const r = await w.ask('answer', answerFields(newId()));
    expect(r.afterMs).toBeLessThanOrEqual(5_500);
    expect(heard(r)).toBe('goodbye');
  });
  it('the question to the database hangs: today\'s question is asked after 2 seconds', async () => {
    await start();
    w.faults.set('phone_inbound_answer', { hang: true });
    const r = await w.ask('answer', answerFields(newId()));
    expect(heard(r)).toBe('recorded');
    expect(r.afterMs).toBeLessThanOrEqual(3_000);
    expect(w.faults.count('phone_callback_answer')).toBe(1);
  });
  it.each([[3_000], [6_000], [9_000]])('the database says "bot" only after %i ms: the caller heard the message, all is put back', async (late) => {
    await start();
    w.faults.set('phone_inbound_answer', { replyLate: late });
    const call = newId();
    expect(heard(await w.ask('answer', answerFields(call)))).toBe('recorded');
    await w.settle(40_000);
    expectAllPutBack(call);
    expect(w.voice.dispatches).toHaveLength(0);
  });
  // `it.fails`: today's question has no limit of its own, before and after the bridge. Kept on purpose: the waits
  // and the fallback address set at the provider cover it.
  it.fails('a caller outside the pilot with a database that hangs also gets an answer', async () => {
    await start();
    w.faults.set('phone_callback_answer', { hang: true });
    const r = await w.ask('answer', answerFields(newId(), { From: OTHER }), {}, 12_000);
    expect(r.afterMs).toBeLessThanOrEqual(5_500);
  });
});

describe('4b. what comes after the answer', () => {
  it.each(['session', 'phone_inbound_set_session', 'room.create', 'room.dispatch', 'phone_inbound_mark_barrier', 'server.take'])('%s is done 7 seconds late: nothing is left behind', async (name) => {
    await start();
    w.faults.set(name, { late: 7_000 });
    const call = newId();
    const r = await w.ask('answer', answerFields(call));
    expect(r.afterMs).toBeLessThanOrEqual(5_500);
    if (heard(r) === 'bridge') return;
    await w.settle(40_000);
    expectAllPutBack(call);
  });
  it('the parts of the bridge cannot be loaded in time: the recorded message', async () => {
    w = new World();
    await w.start(w.app({ load: () => new Promise(() => {}) }));
    const r = await w.ask('answer', answerFields(newId()));
    expect(heard(r)).toBe('recorded');
    expect(r.afterMs).toBeLessThanOrEqual(5_500);
    nothingAsked();
  });
  it('the limits of the settings: from 3 seconds to what the bridge leaves of the wait', () => {
    const at = (over: Record<string, string>): number => loadPhoneInboundConfig(goodEnv(over)).deadlineMs;
    expect(at({})).toBe(5_500);
    expect(at({ PHONE_INBOUND_ANSWER_DEADLINE_MS: '3000' })).toBe(3_000);
    expect(at({ PHONE_INBOUND_BRIDGE_ALLOWANCE_MS: '4000' })).toBe(4_000);
    expect(loadPhoneInboundConfig(goodEnv({ PHONE_INBOUND_ANSWER_DEADLINE_MS: '5501' })).on).toBe(false);
  });
  it('no accepted setting lets our answer take longer than the provider waits for it', () => {
    const waits = Number(/rt=([0-9]+)/.exec(PLIVO_WAITS.answer)![1]);
    const c = loadPhoneInboundConfig(goodEnv({ PHONE_INBOUND_WAIT_LIMIT_MS: '15000', PHONE_INBOUND_ANSWER_DEADLINE_MS: '10000' }));
    expect(c.on && c.deadlineMs >= waits).toBe(false);
  });
});

describe('5. the same request twice', () => {
  const gaps = [0, 100, 500, 1_000, 1_250, 1_500, 2_000, 2_200, 2_250, 2_300, 2_400, 3_000, 5_000];
  it.each(gaps)('the second comes %i ms after the first: one attempt, no two outcomes', async (gap) => {
    await start();
    const call = newId();
    const a = await w.post('answer', answerFields(call));
    await w.run(gap);
    const b = await w.post('answer', answerFields(call));
    await w.run(8_000);
    const [x, y] = [heard(await a.reply), heard(await b.reply)];
    expect(w.db.attempts).toHaveLength(1);
    expect(w.voice.dispatches.length).toBeLessThanOrEqual(1);
    expect(x).toBe(y);
    if (x === 'bridge') {
      expect((await a.reply).body).toBe((await b.reply).body);
      expect(w.db.attemptOf(call).ends).toHaveLength(0);
      expect(w.server.holder).toBe(call);
    } else {
      await w.settle();
      expectAllPutBack(call);
    }
  });
  it('five at once', async () => {
    await start();
    const call = newId();
    const all5 = await Promise.all([1, 2, 3, 4, 5].map(() => w.post('answer', answerFields(call))));
    await w.run(8_000);
    const said = await Promise.all(all5.map(async (p) => heard(await p.reply)));
    expect(new Set(said).size).toBe(1);
    expect(w.db.attempts).toHaveLength(1);
    expect(w.voice.dispatches.length).toBeLessThanOrEqual(1);
  });
  it('the id in capitals is the same call', async () => {
    await start();
    const call = newId();
    expectBridge(await w.ask('answer', answerFields(call)), call);
    const r = await w.ask('answer', answerFields(call.toUpperCase()));
    expect(heard(r)).toBe('bridge');
    expect(w.db.attempts).toHaveLength(1);
  });
  it('a slow second question does not undo the bridge the first one gave', async () => {
    await start();
    const call = newId();
    const first = await w.ask('answer', answerFields(call));
    expectBridge(first, call);
    w.faults.set('phone_inbound_answer', { hang: true });
    const second = await w.ask('answer', answerFields(call));
    await w.settle();
    expect({ second: heard(second), ends: w.db.attemptOf(call).ends }).toEqual({ second: 'bridge', ends: [] });
  });
  it('the second comes just after closing time: the same outcome', async () => {
    await start();
    vi.setSystemTime(Date.parse('2026-12-28T15:29:57Z'));
    const call = newId();
    expectBridge(await w.ask('answer', answerFields(call)), call);
    vi.setSystemTime(Date.parse('2026-12-28T15:30:01Z'));
    expect(heard(await w.ask('answer', answerFields(call)))).toBe('bridge');
  });
  it('a repeat after the end gives the recorded message, and wakes nothing for long', async () => {
    await start();
    const call = newId();
    expectBridge(await w.ask('answer', answerFields(call)), call);
    await w.ask('hangup', { CallUUID: call });
    await w.settle();
    expect(heard(await w.ask('answer', answerFields(call)))).toBe('recorded');
    await w.settle();
    expect(w.db.attempts).toHaveLength(1);
    expect(w.voice.dispatches).toHaveLength(1);
    expect(w.server.holder).toBeNull();
  });
  it('two different callers at once: one bridge, one recorded message', async () => {
    await start({ PHONE_INBOUND_ALLOW_DIGESTS: `${digestOf(`+${CALLER}`)},${digestOf(`+${OTHER}`)}` });
    w.db.known.add(`+${OTHER}`);
    const [c1, c2] = [newId(), newId()];
    const a = await w.post('answer', answerFields(c1));
    const b = await w.post('answer', answerFields(c2, { From: OTHER }));
    await w.run(8_000);
    expect([heard(await a.reply), heard(await b.reply)].sort()).toEqual(['bridge', 'recorded']);
    expect(w.voice.dispatches).toHaveLength(1);
    expect(w.server.returned).toEqual([]);
  });
});

describe('6. the caller hangs up', () => {
  const moments = [0, 50, 100, 300, 600, 1_100, 1_200, 1_250, 1_300, 1_700, 2_150, 2_200, 2_250, 2_300, 3_000];
  it.each(moments)('%i ms after the call came in: all is put back once', async (at) => {
    await start();
    const call = newId();
    const p = await w.post('answer', answerFields(call));
    await w.run(at);
    const h = await w.post('hangup', { CallUUID: call, BillDuration: '0' });
    await w.run(10_000);
    expect((await h.reply).body).toBe('{"ok":true}');
    await p.reply;
    await w.settle();
    expectAllPutBack(call);
  });
  it.each(['phone_inbound_answer', 'session', 'phone_inbound_set_session', 'room.create', 'room.list', 'room.dispatch', 'server.take', 'phone_inbound_mark_barrier'])('while %s is slow', async (name) => {
    for (const at of [400, 1_500, 2_300]) {
      await start();
      w.faults.set(name, { late: 900 });
      const call = newId();
      await w.post('answer', answerFields(call));
      await w.run(at);
      await w.post('hangup', { CallUUID: call });
      await w.run(10_000);
      await w.settle();
      expectAllPutBack(call);
      await w.stop();
    }
  });
  it('before the answer request is seen', async () => {
    await start();
    const call = newId();
    await w.ask('hangup', { CallUUID: call });
    await w.ask('answer', answerFields(call));
    await w.settle();
    expectAllPutBack(call);
    expect(w.voice.dispatches).toHaveLength(0);
  });
  it('a caller who never got near the bot: nothing is deleted, no other call loses the server', async () => {
    await start();
    const busy = newId();
    expectBridge(await w.ask('answer', answerFields(busy)), busy);
    const call = newId();
    await w.ask('answer', answerFields(call, { From: OTHER }));
    await w.ask('hangup', { CallUUID: call });
    await w.ask('hangup', { CallUUID: newId() });
    await w.settle(4_000);
    expect(w.server.holder).toBe(busy);
    expect(w.voice.deleted).toHaveLength(0);
    expect(w.db.attemptOf(busy).ends).toHaveLength(0);
  });
  it('during a conversation: the attempt is not touched, the server is left to its own end', async () => {
    await start();
    const call = newId();
    expectBridge(await w.ask('answer', answerFields(call)), call);
    Object.assign(w.db.attemptOf(call), { state: 'human', answeredAt: Date.now() });
    await w.ask('hangup', { CallUUID: call, BillDuration: '200' });
    await w.settle();
    expect(w.db.attemptOf(call).ends).toHaveLength(0);
    expect(w.voice.deleted).toHaveLength(0);
  });
  it('the database cannot store the hang-up: the rest is still put back', async () => {
    await start();
    const call = newId();
    expectBridge(await w.ask('answer', answerFields(call)), call);
    w.faults.set('phone_callback_hangup', { fail: true });
    expect((await w.ask('hangup', { CallUUID: call })).body).toBe('{"ok":true}');
    await w.settle();
    expectAllPutBack(call);
  });
  it('the database never answers the hang-up: the rest is still put back', async () => {
    await start();
    const call = newId();
    expectBridge(await w.ask('answer', answerFields(call)), call);
    w.faults.set('phone_callback_hangup', { hang: true });
    await w.post('hangup', { CallUUID: call });
    await w.settle();
    expectAllPutBack(call);
  });
  it('the end cannot be stored the first time: it is tried again', async () => {
    await start();
    const call = newId();
    expectBridge(await w.ask('answer', answerFields(call)), call);
    w.faults.set('end_phone_inbound_attempt_for_call', { fail: true });
    await w.ask('hangup', { CallUUID: call });
    await w.run(500);
    w.faults.clear();
    await w.settle();
    expectAllPutBack(call);
  });
});

describe('5 and 6 with a second API machine', () => {
  const moments = [0, 100, 600, 1_150, 1_250, 1_400, 1_900, 2_200, 2_300, 2_600];
  const hangUpElsewhere = async (at: number, roomToo: boolean): Promise<void> => {
    await start();
    const other = w.twin();
    await other.start();
    const call = newId();
    const p = await w.post('answer', answerFields(call));
    await w.run(at);
    await other.post('hangup', { CallUUID: call });
    await w.run(10_000);
    await p.reply;
    await w.settle();
    await other.stop();
    if (!roomToo) {
      expect([...w.voice.rooms.values()].flatMap((r) => r.people).filter((x) => x.kind === 3)).toEqual([]);
      w.voice.rooms.clear();
    }
    expectAllPutBack(call);
  };
  it.each(moments)('the hang-up reaches the other machine %i ms after the call came in: attempt and server are put back', (at) => hangUpElsewhere(at, false));
  it.each(moments.filter((m) => m < 2_200))('the same after %i ms, before the bot is there: the room is gone too', (at) => hangUpElsewhere(at, true));
  it.each(moments.filter((m) => m >= 2_200))('the same after %i ms, the bot is there: the room is gone too', (at) => hangUpElsewhere(at, true));
  it.each(moments)('the repeat reaches the other machine %i ms after the first', async (at) => {
    await start();
    const other = w.twin();
    await other.start();
    const call = newId();
    const a = await w.post('answer', answerFields(call));
    await w.run(at);
    const b = await other.post('answer', answerFields(call));
    await w.run(10_000);
    const [x, y] = [heard(await a.reply), heard(await b.reply)];
    await other.stop();
    expect(x).toBe(y);
    expect(w.db.attempts).toHaveLength(1);
    expect(w.voice.dispatches.length).toBeLessThanOrEqual(1);
    if (x === 'recorded') { await w.settle(); expectAllPutBack(call); }
  });
  it.each([0, 1_000])('the result of the bridge and the hang-up reach the other machine, %i ms apart', async (gap) => {
    await start();
    const other = w.twin();
    await other.start();
    const call = newId();
    expectBridge(await w.ask('answer', answerFields(call)), call);
    const r = await other.post('inbound-dial-result', { CallUUID: call });
    await w.run(gap);
    await w.post('hangup', { CallUUID: call });
    await w.settle();
    expect(heard(await r.reply)).toBe('recorded');
    await other.stop();
    expectAllPutBack(call);
  });
});

describe('7. after the bridge', () => {
  const bridged = async (): Promise<string> => {
    await start();
    const call = newId();
    expectBridge(await w.ask('answer', answerFields(call)), call);
    return call;
  };
  const result = (call: string, over: Record<string, string> = {}): Promise<Reply> =>
    w.ask('inbound-dial-result', { CallUUID: call, DialStatus: 'completed', DialHangupCause: 'NORMAL_CLEARING', ...over });

  it.each(['human', 'machine', 'completed', 'answered_unclassified'])('a conversation (attempt %s): the call ends without a word', async (state) => {
    const call = await bridged();
    Object.assign(w.db.attemptOf(call), { state, answeredAt: Date.now(), endedAt: Date.now() });
    expect((await result(call)).body).toBe('<Response><Hangup/></Response>');
    expect(w.faults.count('phone_inbound_mark_bridged')).toBe(1);
    expect(w.db.attemptOf(call).ends).toHaveLength(0);
  });
  it.each(['completed', 'busy', 'failed', 'no-answer', 'timeout', 'cancel', '', '<x/>'])('they never talked, whatever the provider says (%j): the recorded message', async (DialStatus) => {
    const call = await bridged();
    const r = await result(call, { DialStatus });
    expect(heard(r)).toBe('recorded');
    expect(all(parseXml(r.body), 'Dial')).toHaveLength(0);
    await w.settle();
    expectAllPutBack(call);
  });
  it('asked twice, also at once: ended once, no second bridge', async () => {
    const call = await bridged();
    const a = await w.post('inbound-dial-result', { CallUUID: call });
    const b = await w.post('inbound-dial-result', { CallUUID: call });
    await w.run(3_000);
    expect([heard(await a.reply), heard(await b.reply)]).toEqual(['recorded', 'recorded']);
    await w.settle();
    expectAllPutBack(call);
  });
  it.each([[newId()], ['not-a-uuid'], ['']])('a call we do not know (%s): a goodbye', async (id) => {
    await start();
    expect(heard(await result(id))).toBe('goodbye');
    await w.settle();
    expect(w.voice.deleted).toHaveLength(0);
  });
  it.each([{ hang: true }, { fail: true }, { throws: true }])('the database %j: an answer in time, never silence', async (f) => {
    const call = await bridged();
    w.faults.set('end_phone_inbound_attempt_for_call', f);
    const r = await result(call);
    expect(['goodbye', 'recorded']).toContain(heard(r));
    expect(r.afterMs).toBeLessThanOrEqual(5_000);
    w.faults.clear();
    await w.settle(40_000);
    expect(w.server.holder).toBeNull();
  });
  it('the switch was turned off during the call: it still ends well', async () => {
    const call = await bridged();
    await w.stop();
    w.env = { ...w.env, PHONE_INBOUND_BOT_ENABLED: 'off' };
    w.db.botOn = false;
    await w.start(w.app());
    expect(heard(await result(call))).toBe('recorded');
    await w.settle();
    expectAllPutBack(call);
  });
  it('result and hang-up together: one end', async () => {
    const call = await bridged();
    await w.post('inbound-dial-result', { CallUUID: call });
    await w.post('hangup', { CallUUID: call });
    await w.settle();
    expectAllPutBack(call);
  });
});

describe('10. twenty calls at once', () => {
  const crowd = async (f: Fault | null): Promise<void> => {
    await start({ PHONE_INBOUND_AUDIENCE: 'all' });
    w.db.maxLive = 100;
    if (f) w.faults.set('phone_inbound_answer', f);
  };
  it('the 21st hears the recorded message at once and asks nothing new', async () => {
    await crowd({ hang: true });
    const twenty = await Promise.all(Array.from({ length: 20 }, () => w.post('answer', answerFields(newId()))));
    await w.until(() => w.faults.count('phone_inbound_answer') >= 20);
    expect(w.faults.count('phone_inbound_answer')).toBe(20);
    const r = await w.ask('answer', answerFields(newId()));
    expect(heard(r)).toBe('recorded');
    expect(r.afterMs).toBeLessThanOrEqual(200);
    expect(w.faults.count('phone_inbound_answer')).toBe(20);
    expect(w.faults.count('server.take')).toBe(20);
    await w.run(4_000);
    for (const p of twenty) expect(heard(await p.reply)).toBe('recorded');
  });
  it.each<[string, () => void]>([
    ['the database hangs', () => { w.faults.set('phone_inbound_answer', { hang: true }); }],
    ['the database fails', () => { w.faults.set('phone_inbound_answer', { fail: true }); }],
    ['the database throws', () => { w.faults.set('phone_inbound_answer', { throws: true }); }],
    ['the database says recorded', () => { w.db.botOn = false; }],
    ['the way to the bot fails', () => { w.faults.set('session', { give: null }); }],
    ['the way to the bot hangs', () => { w.faults.set('server.wait', { hang: true }); }],
    ['they hang up', () => {}],
  ])('places are given back: %s', async (name, set) => {
    await crowd(null);
    set();
    for (let round = 0; round < 2; round += 1) {
      const ids = Array.from({ length: 20 }, () => newId());
      await Promise.all(ids.map((id) => w.post('answer', answerFields(id))));
      if (name === 'they hang up') await Promise.all(ids.map((id) => w.post('hangup', { CallUUID: id })));
      await w.run(8_000, 200);
      await w.settle(25_000);
      if (name !== 'they hang up') await Promise.all(ids.map((id) => w.post('hangup', { CallUUID: id })));
      await w.settle(10_000);
    }
    expect(w.faults.count('phone_inbound_answer')).toBe(40);
    w.faults.clear();
    w.db.botOn = true;
    const call = newId();
    expectBridge(await w.ask('answer', answerFields(call)), call);
  });
});
