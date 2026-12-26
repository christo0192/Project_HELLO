/**
 * Independent tests of the inbound bridge: a bot that dies, the signature, what is written down, and the
 * XML that is given to the phone provider.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { loadPhoneInboundConfig, describePhoneInboundConfig, PLIVO_WAITS } from '../integrations/plivo-callback/config.js';
import { buildInboundBridgeXml } from '../integrations/plivo-callback/xml.js';
import {
  all, answerFields, BASE, CALLER, digestOf, goodEnv, heard, KEY, newId, OUR_LINE, parseXml, SIP_PASSWORD, SIP_SUB, SIP_USER, TOKEN, useClock, World, type Fault, type Reply,
} from './support/bridge-indep/world.js';

// The clock of the tests is not real; a busy computer may need long for one with many requests.
vi.setConfig({ testTimeout: 60_000 });
let w: World;
let lines: string[];
const start = async (env: Record<string, string | undefined> = {}): Promise<void> => { w = new World(env); await w.start(); };
beforeEach(() => {
  useClock();
  lines = [];
  vi.spyOn(process.stdout, 'write').mockImplementation((l) => { lines.push(String(l)); return true; });
  vi.spyOn(process.stderr, 'write').mockImplementation((l) => { lines.push(String(l)); return true; });
  for (const k of ['warn', 'error', 'log', 'info', 'debug'] as const) vi.spyOn(console, k).mockImplementation((...a) => { lines.push(a.map((x) => (x instanceof Error ? `${x.stack}` : String(x))).join(' ')); });
});
afterEach(async () => {
  vi.useRealTimers();
  await w?.stop();
  vi.restoreAllMocks();
});
const SIP = 3;
const BOT = 4;
const RECORDER = 2;
/** A caller who was put through and is in the room with the bot. */
async function talking(state: 'admitted' | 'human' = 'human'): Promise<{ call: string; room: string }> {
  await start();
  const call = newId();
  expect(heard(await w.ask('answer', answerFields(call)))).toBe('bridge');
  const room = `phone-${w.db.sessionOf(call)}`;
  await w.run(800);
  w.voice.add(room, { identity: 'sip_0d68f6ea', kind: SIP, attributes: { 'sip.phoneNumber': `+${CALLER}` } });
  if (state === 'human') Object.assign(w.db.attemptOf(call), { state, answeredAt: Date.now() });
  await w.run(20_000, 250);
  expect(w.voice.deleted).toHaveLength(0);
  return { call, room };
}
const dialResult = (call: string): Promise<Reply> => w.ask('inbound-dial-result', { CallUUID: call, DialStatus: 'completed' });

describe('8. the bot dies while the caller is on the line', () => {
  it.each(['admitted', 'human'] as const)('attempt %s: the room is closed within 21 s and the message is heard once', async (state) => {
    const { call, room } = await talking(state);
    const died = Date.now();
    w.voice.leave(room, BOT);
    await w.run(25_000, 250);
    expect(w.voice.deleted.map((d) => d.room)).toEqual([room]);
    expect(w.voice.deleted[0]!.at - died).toBeLessThanOrEqual(21_000);
    expect(w.voice.deleted[0]!.at - died).toBeGreaterThanOrEqual(15_000);
    const r = await dialResult(call);
    expect(heard(r)).toBe('recorded');
    expect(all(parseXml(r.body), 'Dial')).toHaveLength(0);
    await w.settle();
    expect(w.voice.deleted).toHaveLength(1);
  });
  it.each<[string, Fault]>([['hangs', { hang: true }], ['fails', { fail: true }], ['throws', { throws: true }], ['does not know the call', { give: { data: { status: 'not_found' }, error: null } }]])(
    'lost after a first word, and the database %s: no key is offered that does not count, and no silence', async (_n, fault) => {
      const { call, room } = await talking('human');
      w.voice.leave(room, BOT);
      await w.run(25_000, 250);
      w.faults.set('phone_inbound_bot_lost', fault);
      const r = await dialResult(call);
      const x = parseXml(r.body);
      expect(all(x, 'GetDigits')).toHaveLength(0);
      expect(all(x, 'Play').length + all(x, 'Speak').length).toBeGreaterThan(0);
      expect(r.afterMs).toBeLessThanOrEqual(4_000);
    });
  it.each([1_300, 2_600, 3_900, 4_900])('at another point of the look (%i ms later)', async (shift) => {
    const { room } = await talking();
    await w.run(shift, 100);
    const died = Date.now();
    w.voice.leave(room, BOT);
    await w.run(25_000, 100);
    expect(w.voice.deleted[0]!.at - died).toBeLessThanOrEqual(21_000);
  });
  it('a recorder in the room is no company', async () => {
    const { room } = await talking();
    w.voice.add(room, { identity: 'egress-1', kind: RECORDER });
    w.voice.leave(room, BOT);
    await w.run(21_000, 250);
    expect(w.voice.deleted).toHaveLength(1);
  });
  it.each([3_000, 9_000, 12_000, 14_000])('a bot back after %i ms keeps the call', async (back) => {
    const { call, room } = await talking();
    w.voice.leave(room, BOT);
    await w.run(back, 250);
    w.voice.bot(room);
    await w.run(60_000, 250);
    expect(w.voice.deleted).toHaveLength(0);
    expect((await dialResult(call)).body).toBe('<Response><Hangup/></Response>');
  });
  it('lost twice for 11 s, back in between: the call is kept', async () => {
    for (const shift of [0, 1_000, 2_000, 3_000, 4_000]) {
      const { room } = await talking();
      await w.run(shift, 250);
      for (let i = 0; i < 2; i += 1) {
        w.voice.leave(room, BOT);
        await w.run(11_000, 250);
        w.voice.bot(room);
        await w.run(2_000, 250);
      }
      await w.run(10_000, 250);
      expect({ shift, deleted: w.voice.deleted.length }).toEqual({ shift, deleted: 0 });
      await w.stop();
    }
  });
  it('the delete fails once and the bot comes back: a finished talk does not end with the message', async () => {
    const { call, room } = await talking();
    w.faults.set('room.delete', { fail: true });
    w.voice.leave(room, BOT);
    for (let t = 0; t < 25_000 && w.faults.count('room.delete') === 0; t += 100) await w.run(100, 100);
    expect(w.faults.count('room.delete')).toBe(1);
    w.voice.bot(room);
    w.faults.clear();
    await w.run(60_000, 250);
    expect(w.voice.deleted).toHaveLength(0);
    Object.assign(w.db.attemptOf(call), { state: 'completed', endedAt: Date.now() });
    expect((await dialResult(call)).body).toBe('<Response><Hangup/></Response>');
  });
  it('the delete fails: it is tried again', async () => {
    const { room } = await talking();
    w.faults.set('room.delete', { fail: true });
    w.voice.leave(room, BOT);
    await w.run(21_000, 250);
    w.faults.clear();
    await w.run(6_000, 250);
    expect(w.voice.deleted.map((d) => d.room)).toEqual([room]);
  });
  it.each(['room.list', 'phone_inbound_orphan_read'])('%s fails: nothing is deleted on a guess', async (name) => {
    const { room } = await talking();
    w.voice.leave(room, BOT);
    w.faults.set(name, { fail: true });
    await w.run(60_000, 250);
    expect(w.voice.deleted).toHaveLength(0);
    w.faults.clear();
    await w.run(21_000, 250);
    expect(w.voice.deleted.map((d) => d.room)).toEqual([room]);
  });
  it('the conversation was over and only the leg stayed: the call ends without the message', async () => {
    const { call, room } = await talking();
    w.voice.leave(room, BOT);
    Object.assign(w.db.attemptOf(call), { state: 'completed', endedAt: Date.now() });
    await w.run(25_000, 250);
    expect(w.voice.deleted.map((d) => d.room)).toEqual([room]);
    expect((await dialResult(call)).body).toBe('<Response><Hangup/></Response>');
  });
  it('after the end nothing looks at the rooms any more', async () => {
    const { call } = await talking();
    await dialResult(call);
    await w.settle();
    const looked = w.faults.count('room.list');
    await w.run(60_000, 250);
    expect(w.faults.count('room.list')).toBe(looked);
  });

  describe('the look at all rooms', () => {
    const lone = (name: string): void => {
      w.voice.add(name, { identity: 'sip_x', kind: SIP });
      w.voice.rooms.get(name)!.createdAt = Date.now() - 300_000;
    };
    const sweeps = async (n: number): Promise<void> => {
      for (let i = 0; i < n; i += 1) {
        const p = w.rooms.sweepLeftLegs();
        await w.run(5_000, 250);
        await p;
        await w.run(55_000, 1_000);
      }
    };
    it.each<[string, { kind: string; state: string; ended_at: string | null } | null]>([
      ['an outbound call in progress', { kind: 'initial', state: 'human', ended_at: null }],
      ['an outbound call that ended', { kind: 'initial', state: 'completed', ended_at: '2026-12-28T05:00:00Z' }],
      ['a session nobody knows', null],
    ])('%s: a caller alone in it is never thrown out', async (_n, row) => {
      await start();
      const session = newId();
      if (row) w.db.otherSessions.set(session, row);
      lone(`phone-${session}`);
      await sweeps(4);
      expect(w.voice.deleted).toHaveLength(0);
    });
    it('rooms with another name, however like ours, are not touched', async () => {
      await start();
      const s = newId();
      w.db.otherSessions.set(s, { kind: 'inbound', state: 'completed', ended_at: '2026-12-28T05:00:00Z' });
      for (const name of [`phone-info-${s}`, `phone-${s}x`, `xphone-${s}`, `phone-${s.toUpperCase().replace(/[0-9]/g, 'A')}`, `r1-${s}`, `phone-${s}\n`, 'phone-']) lone(name);
      await sweeps(3);
      expect(w.voice.deleted).toHaveLength(0);
    });
    it('a leg left behind by an ended inbound call is taken away; one with a bot is not', async () => {
      await start();
      const [a, b] = [newId(), newId()];
      for (const s of [a, b]) {
        w.db.otherSessions.set(s, { kind: 'inbound', state: 'completed', ended_at: '2026-12-28T05:28:00Z' });
        lone(`phone-${s}`);
      }
      w.voice.bot(`phone-${b}`);
      await sweeps(2);
      expect(w.voice.deleted.map((d) => d.room)).toEqual([`phone-${a}`]);
    });
    it('the process that made the bridge is gone: the room goes within two minutes', async () => {
      await start();
      const s = newId();
      w.db.otherSessions.set(s, { kind: 'inbound', state: 'human', ended_at: null });
      lone(`phone-${s}`);
      await sweeps(3);
      expect(w.voice.deleted.map((d) => d.room)).toEqual([`phone-${s}`]);
    });
    it.each(['room.listAll', 'phone_inbound_orphan_read', 'room.list'])('%s fails: nothing is deleted', async (name) => {
      await start();
      const s = newId();
      w.db.otherSessions.set(s, { kind: 'inbound', state: 'completed', ended_at: '2026-12-28T05:00:00Z' });
      lone(`phone-${s}`);
      w.faults.set(name, { fail: true });
      await sweeps(3);
      expect(w.voice.deleted).toHaveLength(0);
    });
  });
});

describe('9. the signature', () => {
  const ROUTES = ['answer', 'digits', 'hangup', 'inbound-dial-result'] as const;
  const untouched = (): void => {
    expect(w.faults.calls).toEqual([]);
    expect(w.server.holder).toBeNull();
  };
  const refused = (r: Reply, route: string): void => {
    expect(r.status).toBe(200);
    expect(r.body).toBe(route === 'hangup' ? '{"ok":true}' : '<Response><Hangup/></Response>');
  };
  it.each(ROUTES)('%s: missing, wrong, another token, another route, a changed field: nothing happens', async (route) => {
    await start();
    const f = answerFields(newId(), { Digits: '9' });
    const other = route === 'answer' ? 'hangup' : 'answer';
    for (const sign of ['none', 'wrong', { token: 'another-auth-token-99' }, { address: `${BASE}/${KEY}/${other}` }, { address: `${BASE}/${KEY}/${route}/` },
      { address: `${BASE}/${KEY}/${route}?a=1` }, { address: `${BASE.replace('https', 'http')}/${KEY}/${route}` }] as const) {
      refused(await w.ask(route, f, { sign: sign as never }), route);
    }
    refused(await w.ask(route, f, { raw: new URLSearchParams({ ...f, From: '919000000009' }).toString() }), route);
    refused(await w.ask(route, f, { raw: `${new URLSearchParams(f).toString()}&Extra=1` }), route);
    await w.settle(12_000);
    untouched();
  });
  it('a wrong signature cannot end or undo a live call', async () => {
    const { call, room } = await talking('admitted');
    const before = w.faults.calls.length;
    for (const route of ROUTES) await w.ask(route, answerFields(call), { sign: 'wrong' });
    expect(w.db.attemptOf(call).ends).toHaveLength(0);
    expect(w.voice.rooms.has(room)).toBe(true);
    expect(w.faults.calls.slice(before).filter((c) => c.name !== 'room.list')).toEqual([]);
  });
  it.each(ROUTES)('%s: our own form after # passes, every other form is refused', async (route) => {
    await start();
    const own = route === 'digits' ? null : PLIVO_WAITS[route];
    const address = `${BASE}/${KEY}/${route}`;
    const forms = ['#', '#x', '#ct=2000', '#ct=2000&rt=8000', '#ct=2000&rt=8000&rc=1', '#ct=2000&rt=40000&rc=0', '#rt=8000&ct=2000&rc=0', '#ct=2000&rt=8000&rc=0 ', '#CT=2000&rt=8000&rc=0',
      '%23ct=2000&rt=8000&rc=0', '#ct=2000&amp;rt=8000&amp;rc=0', ...Object.values(PLIVO_WAITS), `${PLIVO_WAITS.answer}${PLIVO_WAITS.answer}`].filter((x) => x !== own);
    for (const form of forms) refused(await w.ask(route, answerFields(newId()), { sign: { address: address + form } }), route);
    untouched();
    for (const good of [address, ...(own ? [address + own] : [])]) {
      const n = w.faults.calls.length;
      await w.ask(route, answerFields(newId()), { sign: { address: good } });
      expect(w.faults.calls.length).toBeGreaterThan(n);
      await w.settle(12_000);
    }
  });
  it('without a token nobody is put through, even with the right key', async () => {
    await start({ PLIVO_AUTH_TOKEN: undefined });
    const r = await w.ask('answer', answerFields(newId()), { sign: 'none' });
    expect(heard(r)).toBe('recorded');
    const again = newId();
    expect(heard(await w.ask('inbound-dial-result', { CallUUID: again }, { sign: 'none' }))).toBe('recorded');
    await w.ask('hangup', { CallUUID: again }, { sign: 'none' });
    await w.settle(12_000);
    expect(w.faults.calls.map((c) => c.name)).toEqual(['phone_callback_answer', 'phone_callback_hangup']);
  });
  it('the wrong key: 404 with nothing in it, on every route', async () => {
    await start();
    for (const route of ROUTES) {
      const r = await w.ask(route, answerFields(newId()), { key: `${KEY.slice(0, -1)}Z` });
      expect([r.status, r.body]).toEqual([404, '']);
    }
    untouched();
  });
});

describe('11. what is written down', () => {
  it('no number, digest, id, key, password or address in any line, over good and bad calls', async () => {
    const ids: string[] = [];
    const texts: string[] = [];
    const names = ['server.take', 'phone_inbound_answer', 'server.wait', 'session', 'phone_inbound_set_session', 'room.create', 'room.metadata', 'room.list', 'room.dispatch',
      'phone_inbound_mark_barrier', 'server.release', 'room.delete', 'end_phone_inbound_attempt_for_call', 'phone_inbound_orphan_read', 'phone_callback_answer', 'phone_callback_hangup', 'phone_inbound_mark_bridged'];
    for (const bad of [null, ...names]) {
      await start();
      if (bad) w.faults.set(bad, { fail: true });
      const call = newId();
      ids.push(call);
      for (const [route, extra] of [['answer', {}], ['inbound-dial-result', { DialStatus: `x${CALLER}`, DialHangupCause: `call ${CALLER}`, DialBLegTo: OUR_LINE }], ['hangup', {}]] as const) {
        const r = await w.ask(route, answerFields(call, extra));
        if (heardOr(r) !== 'bridge') texts.push(r.body.replaceAll(KEY, '').replaceAll(BASE, ''));
      }
      await w.ask('answer', answerFields(newId()), { sign: 'wrong' });
      await w.ask('answer', answerFields(newId()), { key: 'x'.repeat(43) });
      await w.settle(20_000);
      const p = w.rooms.sweepLeftLegs();
      await w.run(6_000, 500);
      await p;
      ids.push(...[...w.db.calls.values()].flatMap((c) => [c.session, c.attempt?.id, c.attempt?.engagement]).filter((x): x is string => typeof x === 'string'));
      await w.stop();
    }
    const written = lines.join('\n');
    expect(lines.length).toBeGreaterThan(50);
    const secrets = [CALLER, CALLER.slice(2), OUR_LINE, OUR_LINE.slice(2), digestOf(`+${CALLER}`), KEY, TOKEN, SIP_USER, SIP_PASSWORD, SIP_SUB, 'sip:', 'hooks.example', 'secret detail', 'agent-1', ...ids,
      ...ids.map((x) => x.replace(/-/g, ''))];
    expect(secrets.filter((s) => written.includes(s))).toEqual([]);
    expect(secrets.filter((s) => texts.join('\n').includes(s))).toEqual([]);
    expect(written.replace(/"timestamp":"[^"]*"/g, '')).not.toMatch(/[0-9]{7,}/);
    expect(written).not.toMatch(/[0-9a-f]{8}-[0-9a-f]{4}-/);
  });
  it('the voice platform never gets the number of the caller', async () => {
    await start({ PHONE_INBOUND_CALLER_ID_OVERRIDE: 'on' });
    const r = await w.ask('answer', answerFields(newId()));
    expect(heard(r)).toBe('bridge');
    const told = JSON.stringify(w.faults.calls.filter((c) => c.name.startsWith('room.')));
    expect(told).not.toContain(CALLER.slice(2));
    expect(told).not.toContain(OUR_LINE.slice(2));
    expect(told).not.toContain(digestOf(`+${CALLER}`));
    expect(r.body).not.toContain(CALLER.slice(2));
    expect(all(parseXml(r.body), 'Dial')[0]!.attrs.callerId).toBe(OUR_LINE);
  });
  it('the health answer holds no value that is secret', () => {
    const text = JSON.stringify(describePhoneInboundConfig(loadPhoneInboundConfig(goodEnv())));
    for (const s of [SIP_USER, SIP_PASSWORD, SIP_SUB, digestOf(`+${CALLER}`), 'voice.example', 'indep-lk', 'phone-inbound', TOKEN]) expect(text).not.toContain(s);
  });
});
const heardOr = (r: Reply): string => { try { return heard(r); } catch { return r.body; } };

describe('12. the bridge XML', () => {
  const check = (body: string, call: string, callerId = false): void => {
    const x = parseXml(body);
    expect(x.children.map((c) => c.name)).toEqual(['Dial']);
    const [dial, ...more] = all(x, 'Dial');
    expect(more).toHaveLength(0);
    expect(dial!.children.map((c) => c.name)).toEqual(['User']);
    expect(dial!.text).toBe('');
    const { timeLimit, timeout, method, redirect, action, ...rest } = dial!.attrs;
    expect(Number(timeLimit)).toBe(1_800);
    expect(Number(timeout)).toBeGreaterThan(0);
    expect([method, redirect]).toEqual(['POST', 'true']);
    expect(action!.split('#')[0]).toBe(`${BASE}/${KEY}/inbound-dial-result`);
    expect(rest).toEqual(callerId ? { callerId: OUR_LINE } : {});
    const user = dial!.children[0]!;
    expect(user.text).toBe(`sip:phone-${w.db.sessionOf(call)}@${SIP_SUB}.india.sip.livekit.cloud;transport=tcp`);
    expect(user.attrs).toEqual({ sipHeaders: `HikuAttempt=${w.db.attemptOf(call).id.replace(/-/g, '')}`, sipAuthUsername: SIP_USER, sipAuthPassword: SIP_PASSWORD });
    expect(user.attrs.sipHeaders).toMatch(/^HikuAttempt=[0-9a-f]{32}$/);
  };
  it('a plain call', async () => {
    await start();
    const call = newId();
    check((await w.ask('answer', answerFields(call))).body, call);
  });
  const EVIL = ['"/><Hangup/>', '<Dial><Number>14155550100</Number></Dial>', '&', '&lt;', "' x='", '\r\n<Speak>x</Speak>', ']]>', '\u0000', '\ud83d\ude00', 'x'.repeat(1_000), 'sip:evil@example.test', '${x}', '%22%3E'];
  it.each(EVIL.map((e, i) => [i, e] as const))('hostile text %i in every field that is not read for the decision', async (_i, evil) => {
    await start({ PHONE_INBOUND_CALLER_ID_OVERRIDE: 'on' });
    const call = newId();
    const f = Object.fromEntries(['CallStatus', 'Direction', 'Event', 'CallerName', 'SessionStart', 'ForwardedFrom', 'STIRVerification', 'Digits', 'SIP-H-X', 'BillRate', 'SessionId', 'AttemptId', 'callerId'].map((k) => [k, evil]));
    check((await w.ask('answer', { ...answerFields(call), ...f })).body, call, true);
  });
  it.each(EVIL.map((e, i) => [i, e] as const))('hostile text %i behind or in the called line, the caller and the id', async (_i, evil) => {
    await start({ PHONE_INBOUND_CALLER_ID_OVERRIDE: 'on' });
    const call = newId();
    check((await w.ask('answer', answerFields(call, { To: `${OUR_LINE}${evil}` }))).body, call);
    await w.ask('hangup', { CallUUID: call });
    await w.settle();
    const bad: Record<string, string>[] = [{ From: `${CALLER}${evil}` }, { From: evil }, { CallUUID: `${newId()}${evil}` }, { CallUUID: evil }];
    for (const over of bad) {
      const r = await w.ask('answer', answerFields(newId(), over));
      expect(['recorded', 'goodbye']).toContain(heard(r));
      if (evil.length > 4) expect(r.body).not.toContain(evil);
    }
  });
  it('a line break right after the called line, the caller or the id is not let through', async () => {
    await start({ PHONE_INBOUND_CALLER_ID_OVERRIDE: 'on' });
    const call = newId();
    check((await w.ask('answer', answerFields(call, { To: `${OUR_LINE}\n` }))).body, call);
    expect(heard(await w.ask('answer', answerFields(newId(), { From: `${CALLER}\n` })))).toBe('recorded');
    expect(heard(await w.ask('answer', answerFields(`${newId()}\n`)))).toBe('goodbye');
  });
  it('the builder gives nothing for ids of another shape', () => {
    const good = { baseUrl: BASE, key: KEY, sipUser: SIP_USER, sipPassword: SIP_PASSWORD, sipSubdomain: SIP_SUB, sessionId: newId(), attemptId: newId(), ourLine: null };
    expect(buildInboundBridgeXml(good)).not.toBeNull();
    for (const bad of ['', 'x', `${good.sessionId}\n`, good.sessionId.toUpperCase().replace(/[0-9]/g, 'A'), `${good.sessionId}" x="`]) {
      expect(buildInboundBridgeXml({ ...good, sessionId: bad })).toBeNull();
      expect(buildInboundBridgeXml({ ...good, attemptId: bad })).toBeNull();
    }
    for (const line of ['+91"/>', '918000000009', '+', '+1"', `+${OUR_LINE}\n`]) expect(buildInboundBridgeXml({ ...good, ourLine: line })).toBe(buildInboundBridgeXml(good));
  });
  it('the base address of the settings is escaped: an ampersand in it stays one', () => {
    const xml = buildInboundBridgeXml({ baseUrl: 'https://a.example.test/x&y', key: KEY, sipUser: 'u&<', sipPassword: 'p"\'>', sipSubdomain: 's', sessionId: newId(), attemptId: newId(), ourLine: null })!;
    const user = all(parseXml(xml), 'User')[0]!;
    expect([user.attrs.sipAuthUsername, user.attrs.sipAuthPassword]).toEqual(['u&<', 'p"\'>']);
    expect(all(parseXml(xml), 'Dial')[0]!.attrs.action).toContain('https://a.example.test/x&y/');
  });
  it('unknown callers with the clips on: well-formed, and only when both clips can be played', async () => {
    w = new World({ PHONE_INBOUND_AUDIENCE: 'all', PHONE_INBOUND_UNKNOWN_CLIPS: 'on', PLIVO_CALLBACK_AUDIO_BASE_URL: 'https://clips.example.test/a&b' }, { usable: () => true });
    await w.start();
    expect(heard(await w.ask('answer', answerFields(newId(), { From: 'anonymous' })))).toBe('clips');
    expect(w.faults.count('server.take')).toBe(0);
    await w.stop();
    w = new World({ PHONE_INBOUND_AUDIENCE: 'all', PHONE_INBOUND_UNKNOWN_CLIPS: 'on', PLIVO_CALLBACK_AUDIO_BASE_URL: 'https://clips.example.test/a' }, { usable: (k?: string) => k !== 'inbound_unknown' } as never);
    await w.start();
    expect(heard(await w.ask('answer', answerFields(newId(), { From: 'anonymous' })))).toBe('recorded');
  });
});
