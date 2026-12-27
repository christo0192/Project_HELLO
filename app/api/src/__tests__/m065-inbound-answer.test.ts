/**
 * A person rings our line and inbound calls are on: what they hear in every case.
 *
 * The table is the list of what can happen and what the caller gets. Each row is a test below with the
 * same id. "Message" is today's recorded greeting, "today" is today's whole path with nothing added.
 *
 *   id   what happens                                               the caller gets        afterwards
 *   G1   the switch is off                                          today                  nothing asked
 *   G2   a setting is missing or unusable                           today                  nothing asked
 *   G3   a timing setting is rubbish or out of bounds               today                  nothing asked
 *   G4   before 09:00 or from 21:00 in India                        today                  server not woken
 *   G5   no number, or not a mobile number                          today, or the clips    server not woken
 *   G6   pilot: a caller who is not on the list                     today                  server not woken
 *   G8   20 calls are being answered here already                   today                  nothing asked
 *   G7   no inbound server is set up                                today                  nothing asked
 *   S1   the database says "recorded"                               its greeting           release, after both answers
 *   S2   the database says "invalid"                                goodbye                release
 *   S3   an unknown caller, clips on                                the two clips          release
 *   S4   the first question fails                                   message (1 s at most)  release at once; end at the hang-up
 *   S5   the first question takes over 2 s, then says "bot"         message at 2 s         release at once; end, release
 *   S9   as S5, but late it says anything else than "bot"            message at 2 s         release at once, and again
 *   S6   that caller's message cannot be read either                goodbye                (router test)
 *   S7   the server question fails, the database holds the claim    the bot                -
 *   S8   the server is busy                                         message                release
 *   B1   everything works                                           the bot                nothing
 *   B2   no session (none, error, too slow)                         message                end, release
 *   B3   the attempt is over when the session is written            message                end, release
 *   B4   the room cannot be made, or too slowly                     message                end, room, release
 *   B5   somebody is in the room already                            message                end, release; the room stays
 *   B6   the server does not come, or the claim is lost             message, no dispatch   end, room, release
 *   B7   the bot cannot be sent                                     message                end, room, release
 *   B8   the bot does not arrive                                    message                end, room, release
 *   B9   the room cannot be read                                    message                end, release; the room stays
 *   B10  another bot comes; or only an old bot is there             message                as B8; as B5
 *   B11  the attempt ended while the bot was coming, or no answer   message                end, room, release
 *   B12  the deadline passes in any step                            message at 5.5 s       end, room, release
 *   B13  the claim is lost between "registered" and the dispatch    message, no dispatch   end, room, release
 *   B14  the real parts are not loaded within a second           today                  (route test)
 *   R1   the same request again, first one not through              message                room, release
 *   R2   the same request again, bot already in the room            the same bridge        nothing
 *   R4   as R2, but the database is slow or fails, or it is 21:00   the same bridge        nothing
 *   R3   the same request again, no session known                   message                nothing until the hang-up
 *   R5   the same request again while the first is worked on here   the first one's answer nothing asked again
 *   R6   the same request again at a process that knows nothing of  the same bridge, or    nothing until the hang-up
 *        the call (new, or another machine), database slow or fails the message             (release only if the server
 *                                                                                          was not with the call before)
 *   H1-3 the caller hangs up at any moment before the bridge        (gone)                 end, room, release
 *   H4   hang-up of a call another machine or a process that is     (gone)                 end, release; room once only
 *        gone answered, before a word                                                      our bot, or nobody, is in it
 *   H6   hang-up of a call this process gave today's message        (gone)                 nothing asked
 *   H5   hang-up after a real conversation                          (gone)                 nothing
 *   D1   the bridge is over, they talked                            hang-up                marked bridged
 *   D2   the bridge failed                                          message                end, room, release
 *   D3   the bridge is over, the attempt was ended before           message                room if still over, release
 *   D4   a call nobody knows                                        goodbye                nothing
 *   D5   the database does not answer                               goodbye                end again later
 *   L1   the bot is lost before its first word                      message, by 20 s       room taken away
 *   L2   the bot is lost during the conversation                    message, by 20 s       room taken away, keys count again
 *   L8   as L2, but the keys cannot be made to count                goodbye                not marked bridged
 *   L3   the bot is back within 15 s, once or again and again       the call goes on       nothing
 *   L9   our bot alone in the room, the call was ended elsewhere    (gone)                 room taken away
 *   L6   the conversation was over, the bot left the caller behind   hang-up                room taken away
 *   L7   the empty room cannot be deleted                           message                tried again every 5 s
 *   L4   the room serves another call, or nobody can say            -                      nothing
 *   E1   the end cannot be written the first time                   -                      written again
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { CALL_UUID, FROM, LINE, NOW } from './support/plivo-callback-cases.js';
import {
  agent, ATTEMPT, BOT, CALLER, callerLeg, CANDIDATE, DIGEST, ENGAGEMENT, FAIL, inboundConfig, NEVER, recorded, ROLE, ROOM,
  SESSION, world, type World,
} from './support/inbound-world.js';

const BRIDGE = { kind: 'bridge', sessionId: SESSION, attemptId: ATTEMPT };
const MESSAGE = { kind: 'greeting', greeting: 'open' };
const DEADLINE = 5_500;

beforeEach(() => { vi.useFakeTimers({ now: NOW }); });
afterEach(() => { vi.useRealTimers(); });

/** The caller hears the message; the attempt is ended for `reason`, the room is gone, the server given back once. */
async function expectMessage(over: Partial<World>, reason: string, check: { room?: boolean; dispatched?: boolean; by?: number } = {}) {
  const t = world(over);
  const { answer, ms } = await t.answer();
  expect(answer).toEqual(MESSAGE);
  expect(ms).toBeLessThanOrEqual(check.by ?? DEADLINE);
  await t.after();
  expect(t.did('end').map((l) => l.with)).toEqual([[CALL_UUID, reason]]);
  expect(t.did('delete').map((l) => l.with)).toEqual(check.room === false ? [] : [ROOM]);
  expect(t.did('release')).toHaveLength(1);
  expect(t.when('release')!).toBeGreaterThanOrEqual(Math.max(t.when('take.done') ?? 0, t.when('sql.done')!));
  expect(t.did('dispatch')).toHaveLength(check.dispatched === true ? 1 : 0);
  return t;
}

describe('G: the gate in memory', () => {
  async function expectToday(t: ReturnType<typeof world>, over: Parameters<typeof t.answer>[0]) {
    const { answer, ms } = await t.answer(over);
    expect(answer).toEqual({ kind: 'today' });
    expect(ms).toBe(0);
    await t.after();
    expect(t.log).toEqual([]);
  }

  it('G1 the switch is off', async () => {
    for (const PHONE_INBOUND_BOT_ENABLED of [undefined, '', 'off', 'false', 'ON', '1']) {
      await expectToday(world(), { config: inboundConfig({ PHONE_INBOUND_BOT_ENABLED }) });
    }
  });
  it('G2 a setting is missing or unusable', async () => {
    for (const [name, value] of [
      ['PHONE_INBOUND_SIP_USER', undefined], ['PHONE_INBOUND_SIP_USER', 'a b'], ['PHONE_INBOUND_SIP_PASSWORD', ''],
      ['PHONE_INBOUND_SIP_PASSWORD', 'short'], ['PHONE_INBOUND_SIP_PASSWORD', `${'x'.repeat(20)}"`],
      ['LIVEKIT_SIP_SUBDOMAIN', undefined], ['LIVEKIT_SIP_SUBDOMAIN', 'a.b/c'], ['LIVEKIT_URL', ''], ['LIVEKIT_API_KEY', ''],
      ['LIVEKIT_API_SECRET', ''], ['PLIVO_AUTH_TOKEN', undefined], ['PLIVO_AUTH_TOKEN', 'short'], ['PHONE_INBOUND_AGENT_NAME', 'no spaces allowed'],
    ] as const) {
      await expectToday(world(), { config: inboundConfig({ [name]: value }) });
    }
  });
  it('G3 a timing setting is rubbish or out of bounds', async () => {
    for (const env of [
      { PHONE_INBOUND_ANSWER_DEADLINE_MS: '2999' }, { PHONE_INBOUND_ANSWER_DEADLINE_MS: '5501' },
      { PHONE_INBOUND_ANSWER_DEADLINE_MS: 'soon' }, { PHONE_INBOUND_BRIDGE_ALLOWANCE_MS: '5500' },
      { PHONE_INBOUND_WAIT_LIMIT_MS: '-1' }, { PHONE_INBOUND_BARRIER_MS: '999' }, { PHONE_INBOUND_BARRIER_MS: '1e9' },
    ]) {
      await expectToday(world(), { config: inboundConfig(env) });
    }
  });
  it('G4 outside 09:00 to 21:00 in India nobody is asked; the edges are right', async () => {
    for (const time of ['03:29:59.999', '15:30:00.000', '20:00:00.000']) {
      await expectToday(world(), { now: new Date(`2026-12-26T${time}Z`) });
    }
    for (const time of ['03:30:00.000', '15:29:59.999']) {
      expect((await world().answer({ now: new Date(`2026-12-26T${time}Z`) })).answer).toEqual(BRIDGE);
    }
  });
  it('G5 no number or no mobile number: today; with the clips on the database is asked, the server is not', async () => {
    for (const from of [null, ['+91', '11', '00000002'].join('')]) {
      await expectToday(world(), { from });
      await expectToday(world(), { from, config: inboundConfig({ PHONE_INBOUND_AUDIENCE: 'all' }) });
      const t = world({ sql: { ms: 50, value: { kind: 'unknown_clips' } } });
      const config = inboundConfig({ PHONE_INBOUND_AUDIENCE: 'all', PHONE_INBOUND_UNKNOWN_CLIPS: 'on' });
      expect((await t.answer({ from, config, clipsUsable: true })).answer).toEqual({ kind: 'unknown_clips' });
      await t.after();
      expect(t.did('take')).toEqual([]);
      // Clips that cannot be played are not asked for, so today's greeting is written on the row and works.
      await expectToday(world(), { from, config, clipsUsable: false });
    }
  });
  it('G6 pilot: only a listed caller; the list of the server or of the setting; an empty list is nobody', async () => {
    await expectToday(world({ pilot: [] }), {});
    await expectToday(world({ pilot: ['0'.repeat(64)] }), {});
    await expectToday(world({ pilot: [] }), { config: inboundConfig({ PHONE_INBOUND_AUDIENCE: 'ALL' }) });
    expect((await world().answer()).answer).toEqual(BRIDGE);
    const fromSetting = inboundConfig({ PHONE_INBOUND_ALLOW_DIGESTS: `nonsense, ${DIGEST.toUpperCase()}` });
    const t = world({ pilot: [] });
    expect((await t.answer({ config: fromSetting })).answer).toEqual(BRIDGE);
    expect(t.did('sql')[0]!.with).toMatchObject({ audience: 'pilot', allowDigests: [DIGEST] });
    const all = world({ pilot: [] });
    expect((await all.answer({ config: inboundConfig({ PHONE_INBOUND_AUDIENCE: 'all' }) })).answer).toEqual(BRIDGE);
    expect(all.did('sql')[0]!.with).toMatchObject({ audience: 'all', allowDigests: [] });
  });
  it('G7 no inbound server is set up', async () => {
    await expectToday(world({ configured: false }), {});
  });
});

describe('G8: the most calls answered at once', () => {
  it('twenty; the next one hears today\'s message at once; a retry of one of the twenty is not counted; then there is room again', async () => {
    const t = world({ registered: { value: NEVER }, recheck: { value: NEVER }, end: [{ value: { status: 'ended', roomName: null } }] });
    const got: Record<number, string> = {};
    const ring = (n: number) => void t.calls.answer({
      callUuid: CALL_UUID.replace(/^.{8}/, String(10_000_000 + n)), from: CALLER, to: null, now: NOW, startedAt: Date.now(),
      config: inboundConfig(), clipsUsable: false,
    }).then((a) => { got[n] = a.kind; });
    for (let n = 0; n < 20; n += 1) ring(n);
    ring(20);
    await vi.advanceTimersByTimeAsync(0);
    expect(got).toEqual({ 20: 'today' });
    expect(t.did('take')).toHaveLength(20);
    expect(t.did('sql')).toHaveLength(20);
    expect(t.notes).toEqual(['phone_inbound_too_many_here']);
    ring(3);
    await vi.advanceTimersByTimeAsync(0);
    expect(t.did('sql')).toHaveLength(20);
    await vi.advanceTimersByTimeAsync(DEADLINE);
    expect(Object.values(got).filter((k) => k === 'greeting')).toHaveLength(20);
    ring(21);
    await vi.advanceTimersByTimeAsync(0);
    expect(t.did('sql')).toHaveLength(21);
  });
});

describe('S: the two questions', () => {
  it('both go out at once, with the caller, the clock and the switches', async () => {
    const t = world();
    await t.answer({ config: inboundConfig({ PHONE_INBOUND_HONOUR_HALT: 'true' }) });
    expect(t.when('take')).toBe(0);
    expect(t.when('sql')).toBe(0);
    expect(t.did('take')[0]!.with).toEqual([CALL_UUID, CALLER]);
    expect(t.did('sql')[0]!.with).toEqual({
      callUuid: CALL_UUID, from: CALLER, to: `+${LINE}`, now: NOW, honourHalt: true, audience: 'pilot', allowDigests: [DIGEST],
      unknownClips: false, infoCalls: false,
    });
  });
  it('S1 recorded: its greeting at once; the server is given back only when both questions are answered', async () => {
    for (const greeting of ['open', 'closed', 'limited'] as const) {
      for (const [take, sql] of [[900, 100], [100, 900]] as const) {
        const t = world({ take: { ms: take, value: { claimed: true } }, sql: { ms: sql, value: recorded(greeting) } });
        const { answer, ms } = await t.answer();
        expect(answer).toEqual({ kind: 'greeting', greeting });
        expect(ms).toBe(sql);
        await t.after();
        expect(t.when('release')).toBe(900);
        expect(t.did('release')).toHaveLength(1);
        expect(t.order()).toEqual(['take', 'sql', 'release']);
      }
    }
  });
  it('S2 invalid', async () => {
    const t = world({ sql: { ms: 100, value: { kind: 'invalid' } } });
    expect((await t.answer()).answer).toEqual({ kind: 'invalid' });
    await t.after();
    expect(t.did('release')).toHaveLength(1);
  });
  it('S3 an unknown caller with a mobile number', async () => {
    const t = world({ sql: { ms: 100, value: { kind: 'unknown_clips' } }, take: { ms: 50, value: { claimed: false, reason: 'refused' } } });
    const config = inboundConfig({ PHONE_INBOUND_AUDIENCE: 'all', PHONE_INBOUND_UNKNOWN_CLIPS: 'on' });
    expect((await t.answer({ config, clipsUsable: true })).answer).toEqual({ kind: 'unknown_clips' });
    expect(t.did('sql')[0]!.with).toMatchObject({ unknownClips: true });
    await t.after();
    expect(t.did('release')).toHaveLength(1);
  });
  it('S4 the first question fails: today\'s question instead, and whatever it wrote is ended when the caller hangs up', async () => {
    const t = world({ sql: { ms: 1_500, value: FAIL }, end: [{ ms: 50, value: { status: 'not_found', roomName: null } }] });
    const { answer, ms } = await t.answer();
    expect(answer).toEqual({ kind: 'today_bounded' });
    expect(ms).toBe(1_500);
    await t.after();
    // Nobody can say whether this was the first request: the attempt stays. The server is free for the next caller.
    expect(t.order()).toEqual(['take', 'sql', 'release']);
    expect(t.when('release')).toBe(1_500);
    t.calls.hungUp(CALL_UUID);
    await t.after();
    expect(t.order()).toEqual(['take', 'sql', 'release', 'end', 'release']);
    expect(t.did('end')[0]!.with).toEqual([CALL_UUID, 'caller_left']);
  });
  it('S4 S5 the caller hangs up before the late answer or its failure: ended after it all the same', async () => {
    for (const sql of [{ ms: 6_000, value: FAIL }, { value: NEVER }, { ms: 6_000, value: BOT }] as Array<World['sql']>) {
      const t = world({ sql, end: [{ value: { status: 'not_found', roomName: null } }, { value: { status: 'ended', roomName: null } }] });
      await t.answer();
      t.calls.hungUp(CALL_UUID);
      await t.after();
      expect(t.did('end').map((l) => l.with)).toEqual([[CALL_UUID, 'caller_left'], [CALL_UUID, 'caller_left']]);
      expect(t.did('release').at(-1)!.at).toBeGreaterThanOrEqual(6_000);
    }
  });
  it('S9 the late answer is not "bot": the server is given back, nothing is ended', async () => {
    for (const value of [recorded(), { kind: 'invalid' }] as Array<World['sql']['value']>) {
      const t = world({ sql: { ms: 6_000, value } });
      await t.answer();
      await t.after();
      expect(t.order()).toEqual(['take', 'sql', 'release', 'release']);
      expect(t.did('release').map((l) => l.at)).toEqual([2_000, 6_000]);
    }
  });
  it('S5 the first question is late and says "bot" after the caller got the message', async () => {
    const t = world({ sql: { ms: 6_000, value: BOT }, end: [{ ms: 50, value: { status: 'ended', roomName: null } }] });
    const { answer, ms } = await t.answer();
    expect(answer).toEqual({ kind: 'today_bounded' });
    expect(ms).toBe(2_000);
    await t.after();
    expect(t.when('end')).toBe(6_000);
    expect(t.when('release')).toBe(2_000);
    expect(t.did('release').at(-1)!.at).toBeGreaterThanOrEqual(6_000);
    expect(t.order()).toEqual(['take', 'sql', 'release', 'end', 'release']);
  });
  it('S7 the server question fails in any way while the database holds the claim: the bot', async () => {
    for (const take of [
      { ms: 1_200, value: { claimed: false, reason: 'error' } }, { ms: 100, value: FAIL }, { value: NEVER },
      { ms: 10, value: { claimed: false, reason: 'busy' } },
    ] as Array<World['take']>) {
      const t = world({ take });
      expect((await t.answer()).answer).toEqual(BRIDGE);
      expect(t.when('wait')).toBe(200);
      expect(t.did('release')).toEqual([]);
    }
  });
  it('S8 busy: the database refuses too, the message comes at once', async () => {
    const t = world({ take: { ms: 50, value: { claimed: false, reason: 'busy' } }, sql: { ms: 120, value: recorded() } });
    expect(await t.answer()).toEqual({ answer: MESSAGE, ms: 120 });
    await t.after();
    expect(t.order()).toEqual(['take', 'sql', 'release']);
  });
});

describe('B: the way to the bot', () => {
  it('B1 works: the session and the room are made while the server wakes, the bot is sent after "registered"', async () => {
    const t = world({ orphans: { value: [{ sessionId: SESSION, found: true, kind: 'inbound', state: 'admitted', endedAt: null }] } });
    const { answer, ms } = await t.answer();
    expect(answer).toEqual(BRIDGE);
    expect(t.order()).toEqual(['take', 'sql', 'session', 'wait', 'setSession', 'room', 'dispatch', 'mark']);
    expect(t.did('wait').map((l) => [l.at, l.with])).toEqual([[200, [CALL_UUID, DEADLINE]]]);
    expect(t.did('session')[0]!.with).toEqual({
      engagementId: ENGAGEMENT, candidateId: CANDIDATE, roleId: ROLE, existingSessionId: null,
    });
    expect(t.did('setSession')[0]!.with).toEqual([CALL_UUID, SESSION]);
    expect(t.when('dispatch')).toBe(1_500);
    const [room, name, metadata] = t.did('dispatch')[0]!.with as [string, string, string];
    expect([room, name]).toEqual([ROOM, 'phone-inbound']);
    expect(JSON.parse(metadata)).toEqual({ session_id: SESSION, attempt_id: ATTEMPT, epoch: 7, channel: 'phone' });
    expect(ms).toBeLessThan(3_500);
    await t.after();
    for (const never of ['end', 'release', 'delete']) expect(t.did(never)).toEqual([]);
    expect(t.steps.map(([n]) => n)).toEqual(['sql', 'session', 'room', 'registered', 'dispatch', 'join', 'mark', 'total']);
  });
  it('B2 no session', async () => {
    const end = [{ ms: 80, value: { status: 'ended' as const, roomName: null } }];
    await expectMessage({ session: { ms: 100, value: null }, end }, 'session_error', { room: false, by: 300 });
    await expectMessage({ session: { ms: 100, value: FAIL }, end }, 'session_error', { room: false, by: 300 });
    await expectMessage({ session: { ms: 100, value: 'not-an-id' }, end }, 'session_error', { room: false, by: 300 });
    const slow = await expectMessage({ session: { ms: 4_000, value: SESSION }, end }, 'session_error', { room: false, by: 1_700 });
    expect(slow.did('room')).toEqual([]);
  });
  it('B3 the attempt is over when the session is written, or that cannot be written', async () => {
    const end = [{ ms: 80, value: { status: 'already_ended' as const, roomName: null } }];
    const lost = await expectMessage({ setSession: { ms: 50, value: false }, end }, 'replay', { room: false });
    expect(lost.did('room')).toEqual([]);
    await expectMessage({ setSession: { ms: 50, value: FAIL } }, 'session_error');
  });
  it('B4 the room cannot be made', async () => {
    await expectMessage({ room: { ms: 50, value: FAIL } }, 'room_error');
    const late = await expectMessage({ room: { ms: 3_000 } }, 'room_error', { by: 3_100 });
    // It was made after the caller had the message; it is still taken away, once it is there.
    expect(late.when('delete')!).toBeGreaterThanOrEqual(3_550);
  });
  it('B4 a room that takes as long as measured on the real provider (0.90 to 1.33 s) does not cost the caller the bot', async () => {
    for (const ms of [900, 1_000, 1_330, 2_000]) {
      expect((await world({ room: { ms } }).answer()).answer, `${ms} ms`).toEqual(BRIDGE);
    }
  });
  it('B5 somebody is in the room already: the message at once, and nobody in it is thrown out', async () => {
    for (const inRoom of [[agent('agent-old'), callerLeg], [callerLeg], [agent('a'), agent('b')]]) {
      const t = await expectMessage({ inRoom, end: [{ value: { status: 'ended', roomName: ROOM } }, { value: { status: 'already_ended', roomName: ROOM } }] },
        'room_error', { room: false, by: 700 });
      expect(t.notes).toContain('phone_inbound_unbridged_occupied');
      // Nor when this caller hangs up after the message, or Plivo sends the request again.
      t.calls.hungUp(CALL_UUID);
      await t.after();
      t.w.sql = { value: recorded('open', ROOM) };
      await t.answer();
      await t.after();
      expect(t.did('delete')).toEqual([]);
    }
  });
  it('B5 a bot of an earlier leg that does not leave keeps its room, whether ours comes or not', async () => {
    const stays = await expectMessage({ inRoom: [agent('agent-old')] }, 'room_error', { room: false, dispatched: true });
    expect(stays.notes).toContain('phone_inbound_unbridged_occupied');
    await expectMessage({ inRoom: [agent('agent-old')], joinMs: 60_000 }, 'barrier', { room: false, dispatched: true });
  });
  it('B5 a caller who comes in while our bot is on its way keeps the room too', async () => {
    const t = world({ joinMs: 60_000 });
    const { answer } = await t.answer({ at: { 2_500: () => { t.w.inRoom = [callerLeg]; } } });
    expect(answer).toEqual(MESSAGE);
    await t.after();
    expect(t.did('dispatch')).toHaveLength(1);
    expect(t.did('delete')).toEqual([]);
  });
  it('B6 the server does not come, or the claim is lost', async () => {
    await expectMessage({ registered: { ms: 900, value: 'lost' } }, 'worker_no_join', { by: 1_150 });
    await expectMessage({ registered: { ms: 0, value: 'off' } }, 'worker_no_join');
    await expectMessage({ registered: { value: NEVER } }, 'deadline', { by: DEADLINE });
  });
  it('B7 the bot cannot be sent', async () => {
    await expectMessage({ dispatch: { ms: 100, value: FAIL } }, 'room_error', { dispatched: true });
    await expectMessage({ dispatch: { value: NEVER } }, 'room_error', { dispatched: true, by: 2_600 });
  });
  it('B7 the bot was sent too slowly: the room goes only after that request is over, which could make it again', async () => {
    const t = await expectMessage({ dispatch: { ms: 4_000 } }, 'room_error', { dispatched: true, by: 2_600 });
    expect(t.when('delete')!).toBeGreaterThanOrEqual(t.when('dispatch.done')!);
  });
  it('B8 the bot does not arrive: after the join wait, not later', async () => {
    const t = await expectMessage({ joinMs: 60_000 }, 'barrier', { dispatched: true, by: 4_700 });
    expect(t.when('end')!).toBeGreaterThanOrEqual(4_650);
  });
  it('B9 the room cannot be read', async () => {
    await expectMessage({ list: { ms: 20, value: FAIL } }, 'room_error', { room: false });
  });
  it('B10 a bot of another name', async () => {
    await expectMessage({ joins: agent('agent-new', 'phone-other') }, 'barrier', { dispatched: true });
    // A bot without a name on it counts: the name is a mark of the SDK, not of ours.
    expect((await world({ joins: agent('agent-new', null) }).answer()).answer).toEqual(BRIDGE);
  });
  it('B11 the attempt ended while the bot was coming, or that cannot be read', async () => {
    await expectMessage({ mark: { ms: 50, value: false } }, 'replay', { dispatched: true });
    await expectMessage({ mark: { ms: 50, value: FAIL } }, 'barrier', { dispatched: true });
  });
  it('B12 the deadline cuts every step and nothing is started after it', async () => {
    const slow: Array<Partial<World>> = [
      { registered: { ms: 5_480, value: 'registered' } },
      { registered: { ms: 3_500, value: 'registered' }, joinMs: 4_000 },
      { registered: { ms: 3_500, value: 'registered' }, joinMs: 1_300, mark: { ms: 900, value: true } },
      { registered: { ms: 4_900, value: 'registered' }, dispatch: { ms: 900 } },
    ];
    for (const over of slow) {
      const t = world(over);
      const { answer, ms } = await t.answer();
      expect(answer).toEqual(MESSAGE);
      expect(ms).toBe(DEADLINE);
      const before = t.did('dispatch').length;
      await t.after();
      expect(t.did('dispatch')).toHaveLength(before);
      expect(t.did('end').map((l) => l.with)).toEqual([[CALL_UUID, 'deadline']]);
      expect(t.did('delete')).toHaveLength(1);
      expect(t.did('release')).toHaveLength(1);
    }
  });
  it('B12 a shorter deadline and a shorter join wait are used', async () => {
    const t = world({ registered: { value: NEVER } });
    expect((await t.answer({ config: inboundConfig({ PHONE_INBOUND_ANSWER_DEADLINE_MS: '3000' }) })).ms).toBe(3_000);
    const u = world({ joinMs: 60_000 });
    expect((await u.answer({ config: inboundConfig({ PHONE_INBOUND_BARRIER_MS: '1000' }) })).ms).toBeLessThanOrEqual(2_700);
  });
  it('B13 the session took longer than the server: the claim is read again right before the dispatch', async () => {
    const over = { registered: { ms: 100, value: 'registered' as const }, session: { ms: 1_200, value: SESSION } };
    const good = world(over);
    expect((await good.answer()).answer).toEqual(BRIDGE);
    expect(good.did('wait')).toHaveLength(2);
    await expectMessage({ ...over, recheck: { ms: 20, value: 'lost' } }, 'worker_no_join');
  });
});

describe('R: the same request again', () => {
  it('R1 the first was not through: the message; its room goes, unless the person is on a new call in it', async () => {
    const t = world({ sql: { ms: 100, value: recorded('open', ROOM) } });
    expect((await t.answer()).answer).toEqual(MESSAGE);
    await t.after();
    expect(t.order()).toEqual(['take', 'sql', 'release', 'orphans', 'delete']);
    const live = world({
      sql: { ms: 100, value: recorded('open', ROOM) },
      orphans: { value: [{ sessionId: SESSION, found: true, kind: 'inbound', state: 'admitted', endedAt: null }] },
    });
    await live.answer();
    await live.after();
    expect(live.did('delete')).toEqual([]);
  });
  it('R2 the bot is in the room: the same bridge, no second dispatch, the server stays with the call', async () => {
    const t = world({ sql: { ms: 100, value: { ...BOT, replay: true, existingSessionId: SESSION } as typeof BOT } });
    expect(await t.answer()).toEqual({ answer: BRIDGE, ms: 100 });
    await t.after();
    expect(t.order()).toEqual(['take', 'sql']);
  });
  it('R3 no session known: the message, and the call is left to its hang-up', async () => {
    const t = world({ sql: { ms: 100, value: { ...BOT, replay: true } as typeof BOT } });
    expect((await t.answer()).answer).toEqual(MESSAGE);
    await t.after();
    expect(t.order()).toEqual(['take', 'sql']);
    t.calls.hungUp(CALL_UUID);
    await t.after();
    expect(t.did('end')[0]!.with).toEqual([CALL_UUID, 'caller_left']);
    expect(t.did('release')).toHaveLength(1);
  });
  it('R5 while the first is worked on here: the same answer at the same moment, one question, one bot', async () => {
    for (const [over, want] of [[{}, BRIDGE], [{ registered: { value: NEVER } }, MESSAGE]] as Array<[Partial<World>, unknown]>) {
      for (const ms of [10, 600, 2_500]) {
        const t = world(over);
        let second: unknown;
        let at = 0;
        const { answer, ms: took } = await t.answer({ at: { [ms]: () => void t.calls.answer({
          callUuid: CALL_UUID, from: CALLER, to: null, now: NOW, startedAt: Date.now(), config: inboundConfig(), clipsUsable: false,
        }).then((a) => { second = a; at = Date.now() - NOW.getTime(); }) } });
        await vi.advanceTimersByTimeAsync(0);
        expect([answer, second]).toEqual([want, want]);
        expect(at % 100_000).toBeGreaterThan(0);
        expect(took).toBeLessThanOrEqual(DEADLINE);
        expect([t.did('take').length, t.did('sql').length, t.did('dispatch').length]).toEqual([1, 1, want === BRIDGE ? 1 : 0]);
        vi.setSystemTime(NOW);
      }
    }
  });
  it('R6 at a process that knows nothing of the call, the database slow or failing: nothing of the live call is touched', async () => {
    const replay = { ...BOT, replay: true, existingSessionId: SESSION } as typeof BOT;
    for (const sql of [{ ms: 2_500, value: replay }, { ms: 10, value: FAIL }, { ms: 5_000, value: FAIL }, { value: NEVER }] as Array<World['sql']>) {
      const t = world({ sql, inRoom: [agent('a')], there: { ms: 30, value: 'registered' } });
      const { answer, ms } = await t.answer();
      expect(answer).toEqual({ kind: 'today_bounded' });
      expect(ms).toBeLessThanOrEqual(2_000);
      await t.after();
      expect(t.order()).toEqual(['take', 'sql']);
      // The server says it is not, cannot say, or never answers: it is given back, and still nothing is ended.
      for (const there of [{ ms: 30, value: 'lost' }, { value: FAIL }, { value: NEVER }] as Array<World['there']>) {
        const other = world({ sql, inRoom: [agent('a')], there });
        await other.answer();
        await other.after();
        expect(other.order()).toEqual(['take', 'sql', 'release']);
      }
    }
  });
  it('R6 the server is asked before this request can have woken it, and only when the database is not quick', async () => {
    const quick = world();
    await quick.answer();
    expect(quick.did('there')).toEqual([]);
    const slow = world({ sql: { ms: 1_800, value: recorded() } });
    await slow.answer();
    expect(slow.did('there').map((l) => l.at)).toEqual([300]);
    const failed = world({ sql: { ms: 40, value: FAIL } });
    await failed.answer();
    await failed.after();
    expect(failed.did('there').map((l) => l.at)).toEqual([40]);
    // Nobody woke it for a caller without a mobile number.
    const none = world({ sql: { ms: 1_800, value: FAIL } });
    await none.answer({ from: null, config: inboundConfig({ PHONE_INBOUND_AUDIENCE: 'all', PHONE_INBOUND_UNKNOWN_CLIPS: 'on' }), clipsUsable: true });
    await none.after();
    expect([none.did('there'), none.did('release')]).toEqual([[], []]);
  });
  it('the first request loses to the second: it does not bridge', async () => {
    const first = world({ mark: { ms: 50, value: false } });
    expect((await first.answer()).answer).toEqual(MESSAGE);
  });
});

describe('H: the caller hangs up', () => {
  it('H1 to H3 at any moment before the bridge: nothing more is started, all is put back', async () => {
    for (const ms of [50, 210, 600, 1_000, 1_480, 1_600, 2_500]) {
      const t = world();
      const { answer } = await t.answer({ at: { [ms]: () => t.calls.hungUp(CALL_UUID) } });
      expect(answer, String(ms)).toEqual(MESSAGE);
      await t.after();
      expect(t.did('end').map((l) => l.with), String(ms)).toEqual([[CALL_UUID, 'caller_left']]);
      expect(t.did('release'), String(ms)).toHaveLength(1);
      expect(t.did('dispatch').length, String(ms)).toBe(ms >= 1_500 ? 1 : 0);
      expect(t.did('mark')).toEqual([]);
    }
  });
  it('H4 a call this machine is not working on', async () => {
    const t = world();
    t.calls.hungUp(CALL_UUID);
    await t.after();
    expect(t.order()).toEqual(['end', 'release', 'orphans', 'delete']);
    expect(t.did('end')[0]!.with).toEqual([CALL_UUID, 'caller_left']);
    // Another machine may have found somebody in that room.
    for (const inRoom of [[callerLeg], [agent('a'), callerLeg], [agent('a'), { identity: 'person', kind: 0 }]]) {
      const kept = world({ inRoom });
      kept.calls.hungUp(CALL_UUID);
      await kept.after();
      expect(kept.did('delete')).toEqual([]);
    }
    const message = world({ end: [{ value: { status: 'not_found', roomName: null } }] });
    message.calls.hungUp(CALL_UUID);
    await message.after();
    expect(message.order()).toEqual(['end', 'release']);
    // Ended by the hang-up in the database already: the room goes only if nobody is on a new call in it.
    const twice = world({ end: [{ value: { status: 'already_ended', roomName: ROOM } }] });
    twice.calls.hungUp(CALL_UUID);
    await twice.after();
    expect(twice.order()).toEqual(['end', 'release', 'orphans', 'delete']);
  });
  it('H4 bridged by a process that is gone, or by another machine: the room is found and goes, with the bot in it', async () => {
    const t = world({ inRoom: [agent('a'), { identity: 'EG_x', kind: 2 }] });
    t.calls.hungUp(CALL_UUID);
    await t.after();
    expect(t.order()).toEqual(['end', 'release', 'orphans', 'delete']);
    expect(t.did('delete')[0]!.with).toBe(ROOM);
    // The caller's leg is still there for a moment.
    const leaving = world({ inRoom: [callerLeg, agent('a')] });
    leaving.calls.hungUp(CALL_UUID);
    await vi.advanceTimersByTimeAsync(3_000);
    expect(leaving.did('delete')).toEqual([]);
    leaving.w.inRoom = [agent('a')];
    await leaving.after();
    expect(leaving.did('delete')).toHaveLength(1);
    // They call again at once, into the same room: its new bot stays.
    const again = world({ inRoom: [callerLeg, agent('a')] });
    again.calls.hungUp(CALL_UUID);
    await vi.advanceTimersByTimeAsync(3_000);
    again.w.orphans = { value: [{ sessionId: SESSION, found: true, kind: 'inbound', state: 'admitted', endedAt: null }] };
    again.w.inRoom = [agent('b')];
    await again.after();
    expect(again.did('delete')).toEqual([]);
    // Ended before this hang-up, or an outbound call by now: a bot in there may be closing another conversation.
    for (const over of [
      { end: [{ value: { status: 'already_ended', roomName: ROOM } }] },
      { orphans: { value: [{ sessionId: SESSION, found: true, kind: 'outbound', state: 'abandoned', endedAt: NOW.toISOString() }] } },
    ] as Array<Partial<World>>) {
      const kept = world({ inRoom: [agent('a')], ...over });
      kept.calls.hungUp(CALL_UUID);
      await kept.after();
      expect(kept.did('delete')).toEqual([]);
    }
  });
  it('H4 the hang-up came before the database had the call: the bot is not sent', async () => {
    const t = world();
    t.calls.hungUp(CALL_UUID);
    await t.after();
    const { answer } = await t.answer();
    expect(answer).toEqual(MESSAGE);
    expect(t.did('dispatch')).toEqual([]);
  });
  it('H4 after the bridge and before a word: our own bot does not stay behind', async () => {
    const t = world();
    expect((await t.answer()).answer).toEqual(BRIDGE);
    t.calls.hungUp(CALL_UUID);
    await t.after();
    expect(t.order().slice(-3)).toEqual(['end', 'release', 'delete']);
    // Over already: a later call of theirs may be closing in that room.
    const later = world({ end: [{ value: { status: 'already_ended', roomName: ROOM } }] });
    await later.answer();
    later.calls.hungUp(CALL_UUID);
    await later.after();
    expect(later.did('delete')).toEqual([]);
  });
  it('H6 this process said today\'s message: nothing is asked; but a call still being answered is stopped', async () => {
    const t = world();
    t.calls.hungUp(CALL_UUID, true);
    await t.after();
    expect(t.log).toEqual([]);
    const busy = world();
    expect((await busy.answer({ at: { 600: () => busy.calls.hungUp(CALL_UUID, true) } })).ms).toBe(600);
  });
  it('H5 after a real conversation nothing is touched', async () => {
    const t = world({ end: [{ value: { status: 'answered', roomName: null } }] });
    t.calls.hungUp(CALL_UUID);
    await t.after();
    expect(t.order()).toEqual(['end']);
  });
});

describe('D: the bridge is over', () => {
  const result = async (over: Partial<World>) => {
    const t = world(over);
    let got: string | undefined;
    const start = Date.now();
    let ms = 0;
    void t.calls.dialResult(CALL_UUID).then((r) => { got = r; ms = Date.now() - start; });
    await t.after();
    return { t, got, ms };
  };
  it('D1 they talked', async () => {
    const { t, got } = await result({ end: [{ ms: 50, value: { status: 'answered', roomName: null } }] });
    expect(got).toBe('answered');
    expect(t.order()).toEqual(['end', 'bridged']);
    // The mark may not exist yet or fail: the caller has hung up or hears the end all the same.
    expect((await result({ end: [{ value: { status: 'answered', roomName: null } }], bridged: { value: FAIL } })).got).toBe('answered');
  });
  it('D2 it failed', async () => {
    const { t, got } = await result({});
    expect(got).toBe('fallback');
    expect(t.did('end')[0]!.with).toEqual([CALL_UUID, 'dial_failed']);
    expect(t.order()).toEqual(['end', 'release', 'delete']);
  });
  it('D3 the attempt was ended before', async () => {
    const { t, got } = await result({ end: [{ value: { status: 'already_ended', roomName: ROOM } }] });
    expect(got).toBe('fallback');
    expect(t.order()).toEqual(['end', 'release', 'orphans', 'delete']);
    const inside = await result({ end: [{ value: { status: 'already_ended', roomName: ROOM } }], inRoom: [callerLeg, agent('a')] });
    expect(inside.t.did('delete')).toEqual([]);
  });
  it('D4 a call nobody knows', async () => {
    for (const status of ['not_found', 'invalid'] as const) {
      const { t, got } = await result({ end: [{ value: { status, roomName: null } }] });
      expect(got).toBe('goodbye');
      expect(t.order()).toEqual(['end']);
    }
  });
  it('D5 the database does not answer: goodbye within two seconds, and the end is written later', async () => {
    const failed = await result({ end: [{ ms: 50, value: FAIL }, { ms: 50, value: { status: 'ended', roomName: ROOM } }] });
    expect(failed.got).toBe('goodbye');
    expect(failed.t.did('end')).toHaveLength(2);
    expect(failed.t.did('release')).toHaveLength(1);
    const late = await result({ end: [{ ms: 4_000, value: { status: 'ended', roomName: ROOM } }] });
    expect([late.got, late.ms]).toEqual(['goodbye', 2_000]);
    expect(late.t.did('delete')).toHaveLength(1);
  });
});

describe('R4: the same request again after the bridge was given', () => {
  it('a database that is slow or fails, or closing time, does not take the bridge back', async () => {
    for (const change of [{ value: NEVER }, { value: FAIL }, { ms: 4_000, value: BOT }, null] as const) {
      const t = world();
      expect((await t.answer()).answer).toEqual(BRIDGE);
      if (change !== null) t.w.sql = change;
      const again = await t.answer(change === null ? { now: new Date('2026-12-26T15:30:01Z') } : {});
      expect(again.answer).toEqual(BRIDGE);
      expect(again.ms).toBeLessThanOrEqual(2_000);
      await vi.advanceTimersByTimeAsync(12_000);
      expect([t.did('end'), t.did('release'), t.did('delete')]).toEqual([[], [], []]);
      expect(t.did('dispatch')).toHaveLength(1);
    }
  });
  it('once the call is over the bridge is not given again', async () => {
    const t = world();
    await t.answer();
    t.calls.hungUp(CALL_UUID);
    t.w.sql = { value: FAIL };
    expect((await t.answer()).answer).toEqual({ kind: 'today_bounded' });
  });
});

describe('L: the bot is lost after the hand-over', () => {
  const live = { ms: 10, value: [{ sessionId: SESSION, found: true, kind: 'inbound', state: 'human', endedAt: null }] };
  /** Bridged, the caller in the room with the bot; after `ms` the bot is gone without a word to anybody. */
  async function lost(over: Partial<World>, ms = 20_000) {
    const t = world({ orphans: live, ...over });
    expect((await t.answer()).answer).toEqual(BRIDGE);
    t.w.inRoom = [callerLeg];
    await vi.advanceTimersByTimeAsync(ms);
    expect(t.did('delete')).toEqual([]);
    t.w.joinMs = Number.POSITIVE_INFINITY;
    return t;
  }
  const end = async (t: ReturnType<typeof world>) => {
    let got: string | undefined;
    void t.calls.dialResult(CALL_UUID).then((r) => { got = r; });
    await t.after();
    return got;
  };
  it('L1 L2 before or after a first word: the room goes within 15 seconds and one look, and the caller hears the message', async () => {
    for (const status of ['ended', 'answered'] as const) {
      const t = await lost({ end: [{ ms: 50, value: { status, roomName: status === 'ended' ? ROOM : null } }] });
      await vi.advanceTimersByTimeAsync(14_000);
      expect(t.did('delete')).toEqual([]);
      await vi.advanceTimersByTimeAsync(6_500);
      expect(t.did('delete').map((l) => l.with)).toEqual([ROOM]);
      expect(t.notes).toContain('phone_inbound_bot_lost');
      const before = t.did('end').length;
      expect(await end(t)).toBe('fallback');
      expect(t.did('end')).toHaveLength(before + 1);
      // Plivo asks again when our reply got lost: the same answer. The keys were made to count once.
      expect(await end(t)).toBe('fallback');
      const keys = t.did('keys').map((l) => (l.with as string[])[0]);
      expect(keys).toEqual(status === 'answered' ? [CALL_UUID] : []);
      expect(t.did('bridged')).toEqual([]);
    }
  });
  it('L8 the keys cannot be made to count, or not in time: goodbye, no key is offered, within two seconds', async () => {
    const answered = { value: { status: 'answered' as const, roomName: null } };
    for (const [keys, first] of [
      [{ value: false }, 0], [{ value: FAIL }, 0], [{ value: NEVER }, 0], [{ ms: 2_001, value: true }, 0],
      // One limit for both questions together.
      [{ ms: 600, value: true }, 1_500],
    ] as const) {
      const t = await lost({ end: [{ ...answered, ms: first }], keys });
      await vi.advanceTimersByTimeAsync(20_500);
      const start = Date.now();
      let got: [string, number] | undefined;
      void t.calls.dialResult(CALL_UUID).then((r) => { got = [r, Date.now() - start]; });
      await vi.advanceTimersByTimeAsync(2_000);
      expect(got?.[0]).toBe('goodbye');
      expect(got![1]).toBeLessThanOrEqual(2_000);
      await vi.advanceTimersByTimeAsync(10_000);
      expect(t.did('bridged')).toEqual([]);
      expect(t.notes).toContain('phone_inbound_keys_failed');
    }
  });
  it('L3 the bot is back in time: the call goes on', async () => {
    const t = await lost({ end: [{ value: { status: 'answered', roomName: null } }] });
    await vi.advanceTimersByTimeAsync(12_000);
    t.w.joinMs = 0;
    await vi.advanceTimersByTimeAsync(10_000);
    t.w.joinMs = Number.POSITIVE_INFINITY;
    await vi.advanceTimersByTimeAsync(12_000);
    expect(t.did('delete')).toEqual([]);
    expect(await end(t)).toBe('answered');
  });
  it('L3 the bot goes twice for 11 seconds and is back in between: the call goes on', async () => {
    for (const shift of [0, 1_000, 2_000, 3_000, 4_000]) {
      const t = await lost({}, 20_000 + shift);
      for (let i = 0; i < 2; i += 1) {
        t.w.joinMs = Number.POSITIVE_INFINITY;
        await vi.advanceTimersByTimeAsync(11_000);
        t.w.joinMs = 0;
        await vi.advanceTimersByTimeAsync(2_000);
      }
      await vi.advanceTimersByTimeAsync(10_000);
      expect([shift, t.did('delete').length]).toEqual([shift, 0]);
    }
  });
  it('L7 the room could not be deleted and the bot came back: a finished conversation ends without the message', async () => {
    const t = await lost({ deleting: { value: FAIL }, end: [{ value: { status: 'answered', roomName: null } }] });
    for (let ms = 0; ms < 25_000 && t.did('delete').length === 0; ms += 100) await vi.advanceTimersByTimeAsync(100);
    expect(t.did('delete')).toHaveLength(1);
    t.w.joinMs = 0;
    await vi.advanceTimersByTimeAsync(20_000);
    expect(t.did('delete')).toHaveLength(1);
    expect(await end(t)).toBe('answered');
    expect(t.did('keys')).toEqual([]);
  });
  it('L9 the caller hung up at the other machine: our bot alone goes too, but only when they never talked', async () => {
    for (const [state, goes] of [['abandoned', true], ['admitted', false], ['completed', false], ['human', false]] as const) {
      const t = world({ orphans: { value: [{ ...live.value[0]!, state }] } });
      expect((await t.answer()).answer).toEqual(BRIDGE);
      await vi.advanceTimersByTimeAsync(14_000);
      expect(t.did('delete')).toEqual([]);
      await vi.advanceTimersByTimeAsync(12_000);
      expect([state, t.did('delete').length]).toEqual([state, goes ? 1 : 0]);
      expect(t.notes).not.toContain('phone_inbound_bot_lost');
    }
  });
  it('L4 the same room serves another kind of call now, or nobody can say: it stays', async () => {
    for (const orphans of [{ value: [{ ...live.value[0]!, kind: 'outbound' }] }, { value: [] }, { value: FAIL }, { value: NEVER }] as const) {
      const t = await lost({ orphans: orphans as World['orphans'] });
      await vi.advanceTimersByTimeAsync(60_000);
      expect(t.did('delete')).toEqual([]);
    }
  });
  it('L6 the conversation was over and the bot left the caller behind: the room goes, and no message follows', async () => {
    const t = await lost({
      orphans: { value: [{ ...live.value[0]!, state: 'completed', endedAt: NOW.toISOString() }] },
      end: [{ value: { status: 'answered', roomName: null } }],
    });
    await vi.advanceTimersByTimeAsync(20_500);
    expect(t.did('delete').map((l) => l.with)).toEqual([ROOM]);
    expect(t.notes).not.toContain('phone_inbound_bot_lost');
    expect(await end(t)).toBe('answered');
  });
  it('L7 the room cannot be deleted: tried again at the next look', async () => {
    const t = await lost({});
    t.w.deleting = { value: FAIL };
    await vi.advanceTimersByTimeAsync(20_500);
    const tried = t.did('delete').length;
    expect(tried).toBeGreaterThan(0);
    await vi.advanceTimersByTimeAsync(5_000);
    expect(t.did('delete').length).toBeGreaterThan(tried);
  });
  it('L5 the looks stop with the call: at its end, at the hang-up, and after half an hour', async () => {
    for (const stop of [
      (t: ReturnType<typeof world>) => { void t.calls.dialResult(CALL_UUID); },
      (t: ReturnType<typeof world>) => { t.calls.hungUp(CALL_UUID); },
      () => vi.advanceTimersByTimeAsync(31 * 60_000),
    ]) {
      const t = world({ end: [{ value: { status: 'answered', roomName: null } }] });
      await t.answer();
      await stop(t);
      await vi.advanceTimersByTimeAsync(10_000);
      const looks = t.did('list').length;
      expect(looks).toBeGreaterThan(2);
      await vi.advanceTimersByTimeAsync(60_000);
      expect(t.did('list')).toHaveLength(looks);
      expect(vi.getTimerCount()).toBe(0);
    }
  });
});

describe('E: after the reply', () => {
  it('E1 the end is tried again; without any end the server is still given back and the room kept', async () => {
    const t = world({
      registered: { ms: 100, value: 'lost' }, end: [{ ms: 50, value: FAIL }, { ms: 50, value: { status: 'ended', roomName: ROOM } }],
    });
    expect((await t.answer()).answer).toEqual(MESSAGE);
    await t.after();
    expect(t.did('end')).toHaveLength(2);
    const never = world({ registered: { ms: 100, value: 'lost' }, end: [{ value: FAIL }] });
    await never.answer();
    await never.after();
    expect(never.did('end')).toHaveLength(2);
    expect(never.did('release')).toHaveLength(1);
    expect(never.notes).toContain('phone_inbound_end_failed');
  });
  it('nothing that is logged holds a number, a digest or an id', async () => {
    const all: string[] = [];
    for (const over of [{}, { registered: { ms: 1, value: FAIL } }, { deleting: { value: FAIL }, joinMs: 9e9 }, { end: [{ value: FAIL }], joinMs: 9e9 }]) {
      const t = world(over as Partial<World>);
      await t.answer();
      await t.after();
      all.push(...t.notes, ...t.steps.map(([n]) => n));
    }
    expect(all.length).toBeGreaterThan(10);
    for (const line of all) expect(line).toMatch(/^[a-z_]+$/);
    expect(all.join(' ')).not.toMatch(/\d/);
    expect(FROM.length).toBe(12);
  });
});

describe('the time a caller waits', () => {
  // The steps of the design with their usual and their longest time, in milliseconds. The server's part
  // (start, claim, registration) is one wait here. The database calls of this side run beside it.
  const budget = { claim: [100, 300], wake: [1_350, 2_750], dispatch: [150, 350], join: [1_500, 2_000] } as const;
  const run = async (i: 0 | 1, own: { session: number; setSession: number; room: number; list: number; mark: number }) => {
    const t = world({
      take: { ms: budget.claim[i], value: { claimed: true } }, sql: { ms: budget.claim[i], value: BOT },
      registered: { ms: budget.wake[i], value: 'registered' }, session: { ms: own.session, value: SESSION },
      setSession: { ms: own.setSession, value: true }, room: { ms: own.room }, list: { ms: own.list },
      dispatch: { ms: budget.dispatch[i] }, joinMs: budget.join[i], mark: { ms: own.mark, value: true },
    });
    return t.answer();
  };
  it('usual: the bot answers about 3.1 seconds after the call', async () => {
    const { answer, ms } = await run(0, { session: 350, setSession: 50, room: 100, list: 30, mark: 50 });
    expect(answer).toEqual(BRIDGE);
    expect(ms).toBeGreaterThanOrEqual(3_100);
    expect(ms).toBeLessThanOrEqual(3_400);
  });
  it('every step at its longest: 5,400 for the steps of the design, and this side adds its last two reads', async () => {
    const own = { session: 1_400, setSession: 100, room: 900, list: 30, mark: 50 };
    const { answer, ms } = await run(1, own);
    // One look at the room (up to 130) and the mark (50) come on top: 5,580 is past the deadline, so in the
    // case that every step is at its limit together the caller hears the message, at 5,500.
    expect(answer).toEqual(MESSAGE);
    expect(ms).toBe(DEADLINE);
  });
  it('200 ms less anywhere and the bot answers', async () => {
    const own = { session: 1_400, setSession: 100, room: 900, list: 30, mark: 50 };
    const t = world({
      take: { ms: 300, value: { claimed: true } }, sql: { ms: 300, value: BOT }, registered: { ms: 2_550, value: 'registered' },
      session: { ms: own.session, value: SESSION }, setSession: { ms: own.setSession, value: true }, room: { ms: own.room },
      list: { ms: own.list }, dispatch: { ms: 350 }, joinMs: 2_000, mark: { ms: own.mark, value: true },
    });
    const { answer, ms } = await t.answer();
    expect(answer).toEqual(BRIDGE);
    expect(ms).toBeLessThanOrEqual(DEADLINE);
  });
});
