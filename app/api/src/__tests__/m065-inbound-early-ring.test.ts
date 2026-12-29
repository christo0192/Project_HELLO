/**
 * Ringing first (PHONE_INBOUND_EARLY_RING): a caller for the bot hears a ringing tone at once, and Plivo asks
 * /inbound-go what follows. Everything behind real HTTP in the small world of the independent tests: the same
 * database, voice platform and sleeping server, on a fake clock.
 */
import { readFileSync } from 'node:fs';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createCallbackAudio } from '../integrations/plivo-callback/audio.js';
import { loadPhoneInboundConfig, PLIVO_WAITS } from '../integrations/plivo-callback/config.js';
import { answerFields, BASE, CALLER, goodEnv, heard, KEY, newId, parseXml, SIP_PASSWORD, useClock, World, type Reply } from './support/bridge-indep/world.js';

const AUDIO = 'https://web.example.test/phone-callback';
const RING = `<Response><PreAnswer><Play>${AUDIO}/cb-inbound-ring-v1.wav</Play></PreAnswer>`
  + `<Redirect method="POST">${BASE}/${KEY}/inbound-go#ct=2000&amp;rt=8000&amp;rc=1&amp;rp=all</Redirect></Response>`;
/** The clip is three seconds long; Plivo asked /inbound-go 4.7 s after it got the ringing (27 December). */
const CLIP_MS = 3_000;
const GO_AFTER_MS = 4_700;
const SIP = 3;
vi.setConfig({ testTimeout: 60_000 });

let w: World;
let lines: string[];
let usable: (key?: string) => boolean;
beforeEach(() => {
  useClock();
  lines = [];
  usable = (key) => key === 'inbound_ring';
  vi.spyOn(process.stdout, 'write').mockImplementation((l) => { lines.push(String(l)); return true; });
  for (const k of ['warn', 'error', 'log'] as const) vi.spyOn(console, k).mockImplementation((...a) => { lines.push(a.join(' ')); });
});
afterEach(async () => {
  vi.useRealTimers();
  await w?.stop();
  vi.restoreAllMocks();
});

async function start(env: Record<string, string | undefined> = {}): Promise<World> {
  w = new World({ PHONE_INBOUND_EARLY_RING: 'on', PLIVO_CALLBACK_AUDIO_BASE_URL: AUDIO, ...env }, { usable: (k) => usable(k) });
  await w.start();
  return w;
}
const go = (call: string): Promise<Reply> => w.ask('inbound-go', answerFields(call));
/** /answer, which must give the ringing. */
async function ring(call = newId()): Promise<string> {
  const r = await w.ask('answer', answerFields(call));
  expect([r.status, r.type.startsWith('text/xml'), r.body]).toEqual([200, true, RING]);
  parseXml(r.body);
  return call;
}
function allPutBack(call: string, reason?: string): void {
  const { ends } = w.db.attemptOf(call);
  expect({ ends: ends.length, holder: w.server.holder, rooms: [...w.voice.rooms.keys()] }).toEqual({ ends: 1, holder: null, rooms: [] });
  if (reason !== undefined) expect(ends).toEqual([reason]);
  expect(w.server.returned).toEqual(w.server.claims);
}
/** One of each, however often either request came. */
function oneOfEach(): void {
  expect({ asked: w.faults.count('phone_inbound_answer'), sent: w.voice.dispatches.length, rooms: w.faults.count('room.create'), attempts: w.db.attempts.length })
    .toEqual({ asked: 1, sent: 1, rooms: 1, attempts: 1 });
}
const step = (name: string): number[] => lines.filter((l) => l.includes(`"error_category":"${name}"`) && l.includes('phone_inbound_step'))
  .map((l) => Number(/"duration_sec":([0-9.]+)/.exec(l)![1]));

describe('the way to the bot', () => {
  it('with the times measured on 27 December: ringing after 0.2 s, and the bot is there before Plivo asks', async () => {
    await start();
    w.faults.set('phone_inbound_answer', { late: 230 });
    w.faults.set('session', { late: 700 });
    w.faults.set('phone_inbound_set_session', { late: 90 });
    w.faults.set('room.create', { late: 930 });
    w.faults.set('room.list', { late: 60 });
    w.faults.set('room.dispatch', { late: 10 });
    w.faults.set('phone_inbound_mark_barrier', { late: 80 });
    w.server.registerMs = 1_600;
    w.voice.joinMs = 2_200;
    const from = Date.now();
    const call = newId();
    const first = await w.ask('answer', answerFields(call));
    expect(first.body).toBe(RING);
    expect(first.afterMs).toBeLessThanOrEqual(400);
    expect(step('ring')).toHaveLength(1);
    expect(step('ring')[0]).toBeLessThanOrEqual(0.4);
    await w.run(GO_AFTER_MS);
    expect(step('total')[0]).toBeLessThan(GO_AFTER_MS / 1_000);
    const r = await go(call);
    expect([heard(r), r.afterMs <= 100]).toEqual(['bridge', true]);
    expect(r.body).toContain(`sip:phone-${w.db.sessionOf(call)}@`);
    expect(Date.now() - from).toBeLessThan(5_500);
    oneOfEach();
    expect(w.db.attemptOf(call).state).toBe('admitted');
  });
  it('/inbound-go asked early waits for the running answer; asked late it has it at once', async () => {
    await start();
    const early = await ring();
    const r = await go(early);
    expect(heard(r)).toBe('bridge');
    expect(r.afterMs).toBeGreaterThan(1_500);
    await w.ask('hangup', { CallUUID: early });
    await w.settle();
    const late = await ring();
    await w.run(9_000, 250);
    const quick = await go(late);
    expect([heard(quick), quick.afterMs <= 100]).toEqual(['bridge', true]);
  });
  it('`answered`: the same clip and the same next question, but the call is picked up first; then the bridge', async () => {
    await start({ PHONE_INBOUND_EARLY_RING: 'answered' });
    const call = newId();
    const first = await w.ask('answer', answerFields(call));
    expect(first.body).toBe(RING.replace('<PreAnswer>', '').replace('</PreAnswer>', ''));
    expect(first.body).not.toContain('PreAnswer');
    expect(RING).toContain('<PreAnswer><Play>');
    parseXml(first.body);
    await w.run(GO_AFTER_MS);
    expect(heard(await go(call))).toBe('bridge');
    oneOfEach();
  });
  it('is the same bridge as without ringing, letter by letter but for the ids', async () => {
    const plain = (body: string): string => body.replace(/[0-9a-f]{32}|[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}/g, 'id');
    await start();
    const rung = await go(await ring());
    await w.stop();
    await start({ PHONE_INBOUND_EARLY_RING: undefined });
    expect(plain(rung.body)).toBe(plain((await w.ask('answer', answerFields(newId()))).body));
  });
});

describe('either request again', () => {
  it('while it is worked on, and after it: the same bytes, one attempt, one room, one bot', async () => {
    await start();
    w.faults.set('phone_inbound_answer', { late: 500 });
    const call = newId();
    const twice = [await w.post('answer', answerFields(call)), await w.post('answer', answerFields(call))];
    await w.run(700);
    for (const p of twice) expect((await p.reply).body).toBe(RING);
    await ring(call);
    const gone = [await w.post('inbound-go', answerFields(call)), await w.post('inbound-go', answerFields(call))];
    await w.run(5_000);
    const [a, b] = [await gone[0]!.reply, await gone[1]!.reply];
    expect(heard(a)).toBe('bridge');
    expect(b.body).toBe(a.body);
    await ring(call);
    expect((await go(call)).body).toBe(a.body);
    oneOfEach();
    // Much later, with the caller in the room: still the same bridge, and nothing is ended.
    w.voice.add(`phone-${w.db.sessionOf(call)}`, { identity: 'sip_1', kind: SIP });
    await w.run(200_000, 1_000);
    expect((await go(call)).body).toBe(a.body);
    // The ringing is forgotten by now: the database knows the bridge.
    expect((await w.ask('answer', answerFields(call))).body).toBe(a.body);
    expect(w.db.attemptOf(call).ends).toEqual([]);
    expect([w.voice.dispatches.length, w.faults.count('room.create'), w.db.attempts.length]).toEqual([1, 1, 1]);
  });
  it('after a call that did not reach the bot: the message each time, one end', async () => {
    await start();
    w.voice.joinMs = null;
    const call = await ring();
    const a = await go(call);
    expect(heard(a)).toBe('recorded');
    await ring(call);
    expect((await go(call)).body).toBe(a.body);
    await w.settle();
    allPutBack(call);
    oneOfEach();
  });
  it('the clip cannot be played any more when /answer comes again: the answer itself, not silence', async () => {
    await start();
    const call = await ring();
    usable = () => false;
    const r = await w.ask('answer', answerFields(call));
    expect(heard(r)).toBe('bridge');
    expect((await go(call)).body).toBe(r.body);
    oneOfEach();
  });
});

describe('the caller hangs up', () => {
  it.each([[0], [600], [1_800]])('%i ms into the ringing: everything is put back and no bot stays', async (ms) => {
    await start();
    const call = await ring();
    await w.run(ms);
    await w.ask('hangup', { CallUUID: call });
    await w.settle();
    allPutBack(call, 'caller_left');
  });
  it('while /inbound-go waits: it gets its answer, and never a bridge', async () => {
    await start();
    const call = await ring();
    const p = await w.post('inbound-go', answerFields(call));
    await w.run(300);
    await w.ask('hangup', { CallUUID: call });
    await w.run(300);
    expect(heard(p.done()!)).toBe('recorded');
    await w.settle();
    allPutBack(call, 'caller_left');
  });
  it('and Plivo still asks /inbound-go: the answer that was being made, no second clean-up', async () => {
    await start();
    const call = await ring();
    await w.run(600);
    await w.ask('hangup', { CallUUID: call });
    expect(heard(await go(call))).toBe('recorded');
    await w.settle();
    allPutBack(call, 'caller_left');
    expect(w.faults.count('end_phone_inbound_attempt_for_call')).toBe(1);
  });
  it('when the bot is ready and the clip still plays: the room goes with the bot in it', async () => {
    await start();
    w.server.registerMs = 100;
    w.voice.joinMs = 300;
    const call = await ring();
    await w.run(2_000);
    expect(w.voice.rooms.size).toBe(1);
    await w.ask('hangup', { CallUUID: call });
    await w.settle();
    allPutBack(call, 'caller_left');
    expect(heard(await go(call))).toBe('recorded');
    await w.settle();
    allPutBack(call, 'caller_left');
  });
});

describe('the bot does not come', () => {
  it.each<[string, () => void]>([
    ['the server never registers', () => { w.server.registerMs = null; }],
    ['the server hangs', () => { w.faults.set('server.wait', { hang: true }); }],
    ['no session', () => { w.faults.set('session', { give: null }); }],
    ['the room cannot be made', () => { w.faults.set('room.create', { fail: true }); w.faults.set('room.metadata', { fail: true }); }],
    ['the bot cannot be sent', () => { w.faults.set('room.dispatch', { fail: true }); }],
    ['the bot never comes', () => { w.voice.joinMs = null; }],
    ['the bot comes too late', () => { w.voice.joinMs = 9_000; }],
    ['the bot cannot be stored', () => { w.faults.set('phone_inbound_mark_barrier', { fail: true }); }],
    ['storing the bot hangs', () => { w.faults.set('phone_inbound_mark_barrier', { hang: true }); }],
  ])('%s: ringing, then the message by the deadline of the first request, all put back', async (_n, set) => {
    await start();
    set();
    const from = Date.now();
    const call = await ring();
    const r = await go(call);
    expect(heard(r)).toBe('recorded');
    expect(Date.now() - from).toBeLessThanOrEqual(loadPhoneInboundConfig(goodEnv()).deadlineMs + 300);
    w.faults.clear();
    await w.settle();
    allPutBack(call);
  });
});

describe('who hears no ringing', () => {
  it.each<[string, () => void, Record<string, string>]>([
    ['the database is switched off for the bot', () => { w.db.botOn = false; }, {}],
    ['nobody knows the number', () => { w.db.known.clear(); }, {}],
    ['the one place is taken', () => { w.db.maxLive = 0; }, {}],
    ['the question fails', () => { w.faults.set('phone_inbound_answer', { fail: true }); }, {}],
    ['the question hangs', () => { w.faults.set('phone_inbound_answer', { hang: true }); }, {}],
    ['a caller outside the pilot', () => {}, { From: '919000000002' }],
    ['no number', () => {}, { From: 'anonymous' }],
  ])('%s: the message in the first answer, the same as without the setting', async (_n, set, over) => {
    const of = async (setting: string): Promise<string> => {
      await start({ PHONE_INBOUND_EARLY_RING: setting });
      set();
      const r = await w.ask('answer', answerFields(newId(), over));
      await w.settle();
      expect(step('ring')).toEqual([]);
      await w.stop();
      return r.body;
    };
    const off = await of('off');
    expect(off).toContain('<GetDigits');
    expect(await of('on')).toBe(off);
  });
  it('the clip is not usable, or there is no address for it: the bridge in the first answer', async () => {
    usable = (key) => key !== 'inbound_ring';
    await start();
    expect(heard(await w.ask('answer', answerFields(newId())))).toBe('bridge');
    await w.stop();
    usable = () => true;
    await start({ PLIVO_CALLBACK_AUDIO_BASE_URL: '' });
    expect(heard(await w.ask('answer', answerFields(newId())))).toBe('bridge');
  });
  it.each([[undefined], ['off'], ['true'], ['ON'], ['1']])('the setting is %j: the bridge in the first answer, and the clip is not even looked at', async (setting) => {
    const looked: unknown[] = [];
    usable = (key) => { looked.push(key); return key === 'inbound_ring'; };
    await start({ PHONE_INBOUND_EARLY_RING: setting });
    expect(heard(await w.ask('answer', answerFields(newId())))).toBe('bridge');
    expect(looked).not.toContain('inbound_ring');
  });
});

describe('/inbound-go for a call this process does not know', () => {
  it.each([[1_500], [4_000]])('the process was replaced %i ms into the ringing: the message, and the attempt, the room with our bot and the server are given back', async (ms) => {
    await start();
    const call = await ring();
    await w.run(ms);
    expect([...w.voice.rooms.values()].flatMap((r) => r.people)).toHaveLength(ms > 3_000 ? 1 : 0);
    const next = w.twin();
    await w.stop();
    vi.clearAllTimers();
    await next.start();
    w = next;
    expect(heard(await go(call))).toBe('recorded');
    await w.settle();
    expect({ ends: w.db.attemptOf(call).ends, holder: w.server.holder, rooms: w.voice.rooms.size }).toEqual({ ends: ['replay'], holder: null, rooms: 0 });
    expect(lines.join('\n')).toContain('phone_inbound_ring_unknown');
  });
  it('another machine is still at work on it: the caller hears the message, and that one gives up without a bridge', async () => {
    await start();
    const call = await ring();
    const other = w.twin();
    await other.start();
    const p = await other.post('inbound-go', answerFields(call));
    await w.run(300);
    expect(heard(p.done()!)).toBe('recorded');
    await w.settle();
    await other.stop();
    allPutBack(call, 'replay');
    expect(lines.join('\n')).not.toContain('"phone_inbound_bridged"');
  });
  it('a foreign call: the message, nothing is made, and the call that is on goes on', async () => {
    await start();
    const call = await ring();
    expect(heard(await go(newId()))).toBe('recorded');
    expect(heard(await go(call))).toBe('bridge');
    oneOfEach();
  });
  it('a conversation is never ended by it, nor its room taken away', async () => {
    await start();
    const call = await ring();
    expect(heard(await go(call))).toBe('bridge');
    const room = `phone-${w.db.sessionOf(call)}`;
    w.voice.add(room, { identity: 'sip_1', kind: SIP });
    Object.assign(w.db.attemptOf(call), { state: 'human', answeredAt: Date.now() });
    const other = w.twin();
    await other.start();
    expect(heard(await other.ask('inbound-go', answerFields(call)))).toBe('recorded');
    await w.settle();
    await other.stop();
    expect(w.db.attemptOf(call).ends).toEqual([]);
    expect(w.voice.rooms.get(room)?.people).toHaveLength(2);
  });
  it.each([{ hang: true }, { fail: true }])('and the database %j: the message at once all the same', async (f) => {
    await start();
    w.faults.set('end_phone_inbound_attempt_for_call', f);
    const r = await go(newId());
    expect([heard(r), r.afterMs <= 100]).toEqual(['recorded', true]);
  });
  it('the call is over: a late one gets the message and changes nothing', async () => {
    await start();
    const call = await ring();
    await go(call);
    expect(heard(await w.ask('inbound-dial-result', { CallUUID: call, DialStatus: 'failed' }))).toBe('recorded');
    await w.settle();
    expect(heard(await go(call))).toBe('recorded');
    await w.settle();
    allPutBack(call, 'dial_failed');
  });
});

describe('the door of /inbound-go', () => {
  it('takes only a signed request with the right key, over the address with or without its waiting part', async () => {
    await start();
    const call = await ring();
    const address = `${BASE}/${KEY}/inbound-go`;
    for (const sign of ['none', 'wrong', { address: `${BASE}/${KEY}/answer` }, { address: `${address}#ct=1` }] as const) {
      const r = await w.ask('inbound-go', answerFields(call), { sign });
      expect(r.body).toBe('<Response><Hangup/></Response>');
    }
    const wrongKey = await w.ask('inbound-go', answerFields(call), { key: `${KEY.slice(0, -1)}X` });
    expect([wrongKey.status, wrongKey.body]).toEqual([404, '']);
    expect((await w.ask('inbound-go', answerFields(call), { method: 'GET' })).status).toBe(404);
    expect(heard(await w.ask('inbound-go', { ...answerFields(call), CallUUID: 'x' }))).toBe('goodbye');
    expect(w.db.attemptOf(call).ends).toEqual([]);
    for (const url of [address, `${address}${PLIVO_WAITS['inbound-go']}`]) {
      expect(heard(await w.ask('inbound-go', answerFields(call), { sign: { address: url } }))).toBe('bridge');
    }
  });
  it('without Plivo\'s token nobody was sent here: today\'s message, nothing asked and nothing ended', async () => {
    await start({ PLIVO_AUTH_TOKEN: '' });
    const r = await w.ask('inbound-go', answerFields(newId()), { sign: 'none' });
    expect(heard(r)).toBe('recorded');
    await w.settle();
    expect(w.faults.calls).toEqual([]);
  });
  it('the real parts cannot be loaded: the message', async () => {
    await start();
    await w.stop();
    await w.start(w.app({ load: () => Promise.reject(new Error('x')) }));
    expect(heard(await go(newId()))).toBe('recorded');
  });
  it('Plivo waits longer for it than our deadline can be, and the runbook says the same as the code', () => {
    const wait = Number(/rt=([0-9]+)/.exec(PLIVO_WAITS['inbound-go'])![1]);
    const longest = loadPhoneInboundConfig(goodEnv({ PHONE_INBOUND_WAIT_LIMIT_MS: '15000', PHONE_INBOUND_ANSWER_DEADLINE_MS: '7000' }));
    expect([longest.on, wait >= longest.deadlineMs + 1_000]).toEqual([true, true]);
    const runbook = readFileSync(new URL('../../../../docs/runbooks/phone-inbound-bridge.md', import.meta.url), 'utf8');
    expect(runbook).toContain(`| After the ringing | \`${PLIVO_WAITS['inbound-go']}\` |`);
  });
});

it('the ringing names no one, and no log line holds a number, a key, an id or a password', async () => {
  await start();
  const call = await ring();
  const r = await go(call);
  await go(newId());
  await w.ask('hangup', { CallUUID: call });
  await w.settle();
  expect(heard(r)).toBe('bridge');
  for (const secret of [CALLER.slice(2), call]) expect(RING).not.toContain(secret);
  const text = lines.join('\n');
  expect(lines.length).toBeGreaterThan(5);
  for (const secret of [CALLER.slice(2), KEY, SIP_PASSWORD, call, w.db.attemptOf(call).id, AUDIO, '<']) expect(text).not.toContain(secret);
});

describe('the clip', () => {
  const HEADER = 44;
  it('is asked for only when it is wanted', async () => {
    vi.useRealTimers();
    for (const ringClip of [undefined, true]) {
      const asked: string[] = [];
      const audio = createCallbackAudio({
        baseUrl: AUDIO, ...(ringClip ? { ringClip } : {}),
        fetchImpl: (async (url: string) => { asked.push(url); return new Response(null, { headers: { 'content-type': 'audio/wav' } }); }) as never,
      });
      audio.prime();
      await vi.waitFor(() => expect(audio.usable('goodbye')).toBe(true));
      expect(asked.length).toBe(ringClip ? 7 : 6);
      expect(audio.usable('inbound_ring')).toBe(ringClip === true);
      audio.stop();
    }
  });
  it('is the Indian ringing tone, soft, in the format of the other clips, three seconds long', () => {
    const file = (name: string): Buffer => readFileSync(new URL(`../../../web/public/phone-callback/${name}`, import.meta.url));
    const clip = file('cb-inbound-ring-v1.wav');
    expect(clip.subarray(8, 40)).toEqual(file('cb-greet-open-v1.wav').subarray(8, 40));
    const RATE = 16_000;
    expect((clip.length - HEADER) / 2).toBe(CLIP_MS / 1_000 * RATE);
    const part = (from: number, to: number): number[] => {
      const out: number[] = [];
      for (let i = Math.round(from * RATE); i < Math.round(to * RATE); i += 1) out.push(clip.readInt16LE(HEADER + 2 * i));
      return out;
    };
    for (const [from, to] of [[0, 0.4], [0.6, 1]] as const) {
      const tone = part(from + 0.02, to - 0.02);
      expect(tone.filter((v, i) => i > 0 && v >= 0 && tone[i - 1]! < 0).length / (to - from - 0.04)).toBeCloseTo(400, -1);
      expect(Math.max(...tone)).toBeGreaterThan(2_000);
      expect(Math.max(...tone)).toBeLessThan(8_000);
    }
    for (const [from, to] of [[0.4, 0.6], [1, 3]] as const) expect(part(from, to).every((v) => v === 0)).toBe(true);
  });
});
