/**
 * The call-back route with inbound calls on: the XML of every answer, the end of a bridge for every word
 * Plivo can say, faults of ours, and that no secret and no number is ever logged. The decisions behind the
 * answers are tested in m065-inbound-answer.test.ts; here they are given.
 */
import { readFileSync } from 'node:fs';
import express from 'express';
import request from 'supertest';
import { describe, expect, it, vi } from 'vitest';
import { loadPlivoCallbackConfig, PLIVO_WAITS } from '../integrations/plivo-callback/config.js';
import type { InboundAnswer, InboundCalls } from '../integrations/plivo-callback/inbound.js';
import { createPlivoCallbackRouter, type PlivoCallbackRouterDeps } from '../integrations/plivo-callback/router.js';
import { buildInboundBridgeXml } from '../integrations/plivo-callback/xml.js';
import { plivoV3Signature } from '../integrations/plivo-phone/verify.js';
import {
  AUDIO_BASE, BASE, CALL_UUID, CALLBACK_CASES, FROM, KEY, LINE, MOUNT, NOW, ON_ENV, runCase, SIGNING_TOKEN, withLogs,
} from './support/plivo-callback-cases.js';
import { ATTEMPT, CALLER, DIGEST, INBOUND_ENV, inboundConfig, OUR_LINE, SESSION } from './support/inbound-world.js';

const GREETING = /^<Response><GetDigits action="[^"]+\/digits" .*You may have missed our call.*<Hangup\/><\/Response>$/;
const GOODBYE = '<Response><Speak voice="WOMAN" language="en-US">Thank you for calling. Goodbye.</Speak><Hangup/></Response>';
const CLOSING = '<Response><Hangup/></Response>';
const PASSWORD = INBOUND_ENV.PHONE_INBOUND_SIP_PASSWORD!;
const BRIDGE_XML = `<Response><Dial action="${BASE}/${KEY}/inbound-dial-result#ct=2000&amp;rt=5000&amp;rc=1&amp;rp=all" method="POST" redirect="true" timeout="10" timeLimit="1800">`
  + `<User sipHeaders="HikuAttempt=${ATTEMPT.replace(/-/g, '')}" sipAuthUsername="trunkuser" sipAuthPassword="${PASSWORD}">`
  + `sip:phone-${SESSION}@example-sub.india.sip.livekit.cloud;transport=tcp</User></Dial></Response>`;

type Result = 'answered' | 'fallback' | 'goodbye';
/** As Plivo sends it: with its signature. */
function signedPost(app: express.Express, route: string, params: Record<string, string> = {}) {
  const all = { CallUUID: CALL_UUID, From: FROM, To: LINE, ...params };
  return request(app).post(`${MOUNT}/${KEY}/${route}`).type('form').send(all)
    .set('X-Plivo-Signature-V3', plivoV3Signature(SIGNING_TOKEN, `${BASE}/${KEY}/${route}`, all, 'n')).set('X-Plivo-Signature-V3-Nonce', 'n');
}
function setup(over: {
  answer?: InboundAnswer | Error; result?: Result | Error; today?: unknown; todayMs?: number; env?: Record<string, string>;
  inbound?: Record<string, string | undefined>; usable?: (k: string) => boolean;
} = {}) {
  const asked: Array<[string, unknown]> = [];
  const give = async (v: unknown): Promise<never> => { if (v instanceof Error) throw v; return v as never; };
  const calls: InboundCalls = {
    answer: async (i) => { asked.push(['inbound.answer', i]); return give(over.answer ?? { kind: 'today' }); },
    goOn: async (c) => { asked.push(['inbound.go', c]); return give(over.answer ?? { kind: 'greeting', greeting: 'open' }); },
    dialResult: async (c) => { asked.push(['inbound.result', c]); return give(over.result ?? 'answered'); },
    hungUp: (c, today) => { asked.push(['inbound.hangup', today === true ? 'said today' : c]); },
    idle: async () => {},
  };
  const deps: PlivoCallbackRouterDeps = {
    config: loadPlivoCallbackConfig({ ...ON_ENV, PLIVO_AUTH_TOKEN: SIGNING_TOKEN, ...over.env } as NodeJS.ProcessEnv), clock: () => NOW,
    audio: { usable: over.usable ?? (() => false) },
    inbound: { config: inboundConfig(over.inbound), calls },
    store: {
      answer: async (i) => {
        asked.push(['today.answer', i]);
        if (over.todayMs) await new Promise((r) => { setTimeout(r, over.todayMs); });
        return give(over.today === undefined ? { greeting: 'open', replay: false } : over.today);
      },
      digits: async () => 'stale',
      hangup: async (i) => { asked.push(['today.hangup', i]); if (over.today instanceof Error) throw over.today; },
    },
  };
  const app = express();
  app.use(MOUNT, createPlivoCallbackRouter(deps));
  const post = (route: string, params: Record<string, string> = {}) => signedPost(app, route, params);
  return { post, asked, app, deps, names: () => asked.map(([n]) => n) };
}

describe('/answer with inbound calls on', () => {
  it('the bot: the bridge XML, letter by letter, and nothing asked of today\'s path', async () => {
    const t = setup({ answer: { kind: 'bridge', sessionId: SESSION, attemptId: ATTEMPT } });
    const res = await t.post('answer');
    expect([res.status, res.type, res.text]).toEqual([200, 'text/xml', BRIDGE_XML]);
    expect(t.names()).toEqual(['inbound.answer']);
    expect(t.asked[0]![1]).toMatchObject({ callUuid: CALL_UUID, from: CALLER, to: OUR_LINE, now: NOW, clipsUsable: false });
    expect(res.text).not.toContain(FROM);
    expect(res.text).not.toContain('<!--');
  });
  it('with the caller id setting the called line is in it, digits only; without a line it is left out', async () => {
    const answer = { kind: 'bridge', sessionId: SESSION, attemptId: ATTEMPT } as const;
    const inbound = { PHONE_INBOUND_CALLER_ID_OVERRIDE: 'on' };
    const res = await setup({ answer, inbound }).post('answer');
    expect(res.text).toBe(BRIDGE_XML.replace('timeLimit="1800"', `timeLimit="1800" callerId="${LINE}"`));
    expect((await setup({ answer, inbound }).post('answer', { To: 'x' })).text).toBe(BRIDGE_XML);
  });
  it('a greeting is today\'s XML for it; invalid is goodbye', async () => {
    for (const greeting of ['open', 'closed', 'limited'] as const) {
      const today = await setup({ today: { greeting, replay: false } }).post('answer');
      const t = setup({ answer: { kind: 'greeting', greeting } });
      expect((await t.post('answer')).text).toBe(today.text);
      expect(t.names()).toEqual(['inbound.answer']);
    }
    expect((await setup({ answer: { kind: 'invalid' } }).post('answer')).text).toBe(GOODBYE);
  });
  it('the clips for an unknown caller; they are offered only while both can be played', async () => {
    const env = { PLIVO_CALLBACK_AUDIO_BASE_URL: AUDIO_BASE };
    const inbound = { PHONE_INBOUND_UNKNOWN_CLIPS: 'on' };
    const t = setup({ answer: { kind: 'unknown_clips' }, env, inbound, usable: () => true });
    expect((await t.post('answer')).text).toBe(`<Response><Play>${AUDIO_BASE}/cb-inbound-pickup-v1.wav</Play><Wait length="4"/>`
      + `<Play>${AUDIO_BASE}/cb-inbound-unknown-v1.wav</Play><Hangup/></Response>`);
    expect(t.asked[0]![1]).toMatchObject({ clipsUsable: true });
    for (const over of [
      { env, inbound, usable: (k: string) => k !== 'inbound_unknown' }, { env, inbound, usable: (k: string) => k !== 'inbound_pickup' },
      { env, usable: () => true }, { inbound, usable: () => true },
    ]) {
      const u = setup(over);
      await u.post('answer');
      expect(u.asked[0]![1]).toMatchObject({ clipsUsable: false });
    }
  });
  it('the gate said no: today\'s path, asked once', async () => {
    const t = setup();
    expect((await t.post('answer')).text).toMatch(GREETING);
    expect(t.names()).toEqual(['inbound.answer', 'today.answer']);
  });
  it('S4 after a failed question: today\'s question; S6 if that fails too, is late or says invalid: goodbye', async () => {
    const answer = { kind: 'today_bounded' } as const;
    expect((await setup({ answer }).post('answer')).text).toMatch(GREETING);
    expect((await setup({ answer, today: new Error('driver text') }).post('answer')).text).toBe(GOODBYE);
    expect((await setup({ answer, today: null }).post('answer')).text).toBe(GOODBYE);
    const start = Date.now();
    expect((await setup({ answer, todayMs: 5_000 }).post('answer')).text).toBe(GOODBYE);
    expect(Date.now() - start).toBeLessThan(2_500);
  });
  it('a throw where none can be: today\'s path', async () => {
    const t = setup({ answer: new Error('anything') });
    expect((await t.post('answer')).text).toMatch(GREETING);
  });
  it('ids of the wrong shape never become a bridge: the greeting, and the attempt is ended', async () => {
    for (const [sessionId, attemptId] of [['x', ATTEMPT], [SESSION, `${ATTEMPT}"`], [SESSION.toUpperCase().replace('1', 'A'), ATTEMPT]]) {
      const t = setup({ answer: { kind: 'bridge', sessionId: sessionId!, attemptId: attemptId! } });
      expect((await t.post('answer')).text).toMatch(GREETING);
      expect(t.names()).toEqual(['inbound.answer', 'inbound.result']);
    }
  });
  it('the same request again gives the same bytes', async () => {
    const t = setup({ answer: { kind: 'bridge', sessionId: SESSION, attemptId: ATTEMPT } });
    expect((await t.post('answer')).text).toBe((await t.post('answer')).text);
  });
  it('w1 every inbound setting is rubbish and the switch is on: nothing throws, the answers are today\'s', async () => {
    const rubbish = Object.fromEntries([
      'AUDIENCE', 'ALLOW_DIGESTS', 'UNKNOWN_CLIPS', 'INFO_CALLS', 'HONOUR_HALT', 'WAIT_LIMIT_MS', 'BRIDGE_ALLOWANCE_MS',
      'ANSWER_DEADLINE_MS', 'BARRIER_MS', 'AGENT_NAME', 'CALLER_ID_OVERRIDE', 'SIP_USER', 'SIP_PASSWORD',
    ].map((n) => [`PHONE_INBOUND_${n}`, '\u0000 <&"> 1e99 -7']));
    const config = inboundConfig({ ...rubbish, LIVEKIT_SIP_SUBDOMAIN: '../x' });
    expect([config.enabled, config.on, config.timingOk]).toEqual([true, false, false]);
    for (const c of CALLBACK_CASES.filter((x) => x.route === 'answer')) {
      const bad = await runCase(c, (deps) => createPlivoCallbackRouter({ ...deps, inbound: { config } }));
      expect(bad, c.name).toEqual(await runCase(c, createPlivoCallbackRouter));
    }
  });
});

it('B14 the real parts take too long to load: today\'s path for a call, goodbye for the end of a bridge', async () => {
  const t = setup();
  const app = express();
  app.use(MOUNT, createPlivoCallbackRouter({ ...t.deps, inbound: { config: inboundConfig(), load: () => new Promise(() => undefined) } }));
  const post = (route: string) => signedPost(app, route);
  const start = Date.now();
  expect((await post('answer')).text).toMatch(GREETING);
  expect((await post('inbound-dial-result')).text).toBe(GOODBYE);
  expect(Date.now() - start).toBeLessThan(4_500);
});

describe('/inbound-go: what a caller gets after the ringing', () => {
  it('the bridge, letter by letter; or the message, also after a fault; whatever the switches say by now', async () => {
    for (const inbound of [{}, { PHONE_INBOUND_BOT_ENABLED: 'off' }]) {
      const t = setup({ answer: { kind: 'bridge', sessionId: SESSION, attemptId: ATTEMPT }, inbound });
      expect((await t.post('inbound-go')).text).toBe(BRIDGE_XML);
      expect(t.asked).toEqual([['inbound.go', CALL_UUID]]);
      expect((await setup({ answer: new Error('x'), inbound }).post('inbound-go')).text).toMatch(GREETING);
    }
    expect((await setup({ answer: { kind: 'today_bounded' } }).post('inbound-go')).text).toMatch(GREETING);
    expect((await setup({ answer: { kind: 'today_bounded' }, today: new Error('x') }).post('inbound-go')).text).toBe(GOODBYE);
  });
});

describe('/inbound-dial-result', () => {
  const words = ['completed', 'busy', 'failed', 'cancel', 'timeout', 'no-answer', 'NONSENSE', ''];
  it('what counts is whether they talked, whatever Plivo says and whatever the inbound switch says', async () => {
    for (const DialStatus of words) {
      for (const inbound of [{}, { PHONE_INBOUND_BOT_ENABLED: 'off' }]) {
        const of = async (result: Result) => {
          const t = setup({ result, inbound });
          const res = await t.post('inbound-dial-result', { DialStatus, DialHangupCause: 'NORMAL_CLEARING' });
          expect([res.status, res.type]).toEqual([200, 'text/xml']);
          expect(t.asked).toEqual([['inbound.result', CALL_UUID]]);
          return res.text;
        };
        expect(await of('answered')).toBe(CLOSING);
        expect(await of('fallback')).toMatch(GREETING);
        expect(await of('goodbye')).toBe(GOODBYE);
      }
    }
  });
  it('the cause of a hang-up is logged only when it looks like one of Plivo\'s', async () => {
    for (const [cause, logged] of [['NORMAL_CLEARING', 'normal_clearing'], [`Mr ${FROM}`, 'other'], ['x@y.test', 'other'], ['A'.repeat(41), 'other']]) {
      const { lines } = await withLogs(() => setup().post('inbound-dial-result', { DialStatus: 'failed', DialHangupCause: cause! }));
      expect(lines.join('\n')).toContain(`"phase":"${logged}"`);
    }
  });
  it('a fault, or a bad call id: goodbye', async () => {
    expect((await setup({ result: new Error('x') }).post('inbound-dial-result')).text).toBe(GOODBYE);
    const t = setup();
    expect((await t.post('inbound-dial-result', { CallUUID: 'x' })).text).toBe(GOODBYE);
    expect(t.asked).toEqual([]);
  });
  it('stands behind the same key, switch and signature as the other routes', async () => {
    const wrong = await request(setup().app).post(`${MOUNT}/${KEY.slice(0, -1)}y/inbound-dial-result`).type('form').send({ CallUUID: CALL_UUID });
    expect([wrong.status, wrong.text]).toEqual([404, '']);
    const off = setup({ env: { PLIVO_CALLBACK_ENABLED: 'off' } });
    expect((await off.post('inbound-dial-result')).status).toBe(503);
    const t = setup({ result: 'fallback' });
    expect((await t.post('inbound-dial-result').set('X-Plivo-Signature-V3', 'x')).text).toBe(CLOSING);
    expect(t.asked).toEqual([]);
    expect((await t.post('inbound-dial-result')).text).toMatch(GREETING);
    expect((await request(t.app).get(`${MOUNT}/${KEY}/inbound-dial-result`)).status).toBe(404);
  });
});

describe('how long Plivo waits, after a # at the end of an address', () => {
  const signedAs = (url: string) => {
    const t = setup({ answer: { kind: 'bridge', sessionId: SESSION, attemptId: ATTEMPT }, result: 'fallback' });
    const params = { CallUUID: CALL_UUID, From: FROM, To: LINE };
    return (route: string) => request(t.app).post(`${MOUNT}/${KEY}/${route}`).type('form').send(params)
      .set('X-Plivo-Signature-V3', plivoV3Signature(SIGNING_TOKEN, url, params, 'n')).set('X-Plivo-Signature-V3-Nonce', 'n');
  };
  it('a signature over the address passes with that part and without it, and with nothing else', async () => {
    for (const [route, good] of [['answer', BRIDGE_XML], ['inbound-dial-result', GREETING]] as const) {
      const address = `${BASE}/${KEY}/${route}`;
      for (const url of [address, `${address}${PLIVO_WAITS[route]}`]) {
        expect((await signedAs(url)(route)).text, url.slice(address.length)).toMatch(good);
      }
      for (const url of [`${address}#`, `${address}#ct=1`, `${address}?a=b`, `${BASE}/${KEY}/hangup`, `${BASE}/${KEY}/digits${PLIVO_WAITS.answer}`]) {
        expect((await signedAs(url)(route)).text, url.slice(BASE.length + KEY.length)).toBe(CLOSING);
      }
    }
    expect((await signedAs(`${BASE}/${KEY}/digits#ct=2000&rt=8000&rc=0`)('digits')).text).toBe(CLOSING);
  });
  it('the answer is given longer than our own deadline, and the runbook says the same as the code', () => {
    const wait = Number(/rt=([0-9]+)/.exec(PLIVO_WAITS.answer)![1]);
    expect(wait).toBeGreaterThanOrEqual(inboundConfig().deadlineMs + 2_000);
    const runbook = readFileSync(new URL('../../../../docs/runbooks/phone-inbound-bridge.md', import.meta.url), 'utf8');
    for (const [name, part] of [['Answer', PLIVO_WAITS.answer], ['Hang-up', PLIVO_WAITS.hangup], ['Dial action', PLIVO_WAITS['inbound-dial-result']]]) {
      expect(runbook).toContain(`| ${name} | \`${part}\` |`);
    }
  });
});

it('the fallback on the web host is the closing line, and needs nothing of the API', () => {
  const file = readFileSync(new URL('../../../web/public/phone-callback/fallback.xml', import.meta.url), 'utf8');
  expect(file.trim()).toBe(GOODBYE);
});

it('today\'s question for a caller who is not for the bot is waited for as on today\'s line', async () => {
  const t = setup({ answer: { kind: 'today' }, todayMs: 3_500, inbound: { PHONE_INBOUND_ANSWER_DEADLINE_MS: '3000' } });
  expect((await t.post('answer')).text).toMatch(GREETING);
}, 15_000);
it('a hang-up the database never stores is still told to the inbound side; stored, it is told after that', async () => {
  const stuck = setup();
  stuck.deps.store!.hangup = () => new Promise(() => undefined);
  void stuck.post('hangup').timeout(4_000).then(() => {}, () => {});
  await vi.waitFor(() => expect(stuck.names()).toEqual(['inbound.hangup']), 4_000);
  const t = setup();
  await t.post('hangup');
  expect(t.names()).toEqual(['today.hangup', 'inbound.hangup']);
}, 15_000);

describe('without Plivo\'s token nothing is signed, so nothing of the bridge is reachable', () => {
  // The settings say ready here: the router's own check has to hold too.
  const bridge = { kind: 'bridge', sessionId: SESSION, attemptId: ATTEMPT } as const;
  it('the bot is never given out: today\'s greeting, today\'s one question, no password in the reply', async () => {
    for (const PLIVO_AUTH_TOKEN of ['', 'short']) {
      const t = setup({ answer: bridge, env: { PLIVO_AUTH_TOKEN } });
      const res = await t.post('answer');
      expect(res.text).toMatch(GREETING);
      expect(res.text).not.toContain(PASSWORD);
      expect(t.names()).toEqual(['today.answer']);
    }
  });
  it('the end of a bridge: today\'s greeting, nothing asked, nothing ended; a hang-up ends nothing either', async () => {
    const t = setup({ result: 'answered', env: { PLIVO_AUTH_TOKEN: '' } });
    expect((await t.post('inbound-dial-result')).text).toMatch(GREETING);
    await t.post('hangup');
    await new Promise((r) => { setTimeout(r, 20); });
    expect(t.names()).toEqual(['today.hangup']);
  });
});

describe('what this process remembers of a call', () => {
  const heard = (t: ReturnType<typeof setup>) => vi.waitFor(() => {
    expect(t.names().at(-1)).toBe('inbound.hangup');
    return t.asked.at(-1)![1];
  });
  it('answered with today\'s path: a retry stays there, and its hang-up needs no question', async () => {
    const t = setup({ answer: { kind: 'today' } });
    await t.post('answer');
    await t.post('answer');
    expect(t.names()).toEqual(['inbound.answer', 'today.answer', 'today.answer']);
    await t.post('hangup');
    expect(await heard(t)).toBe('said today');
  });
  it('unknown here, or asked: the hang-up is passed on in full, also when a retry got today\'s path', async () => {
    const other = setup();
    await other.post('hangup');
    expect(await heard(other)).toBe(CALL_UUID);
    for (const answer of [{ kind: 'greeting', greeting: 'open' }, { kind: 'today_bounded' }, { kind: 'bridge', sessionId: SESSION, attemptId: ATTEMPT }] as const) {
      const over: { answer: InboundAnswer } = { answer };
      const t = setup(over);
      await t.post('answer');
      over.answer = { kind: 'today' };
      await t.post('answer');
      expect(t.asked.filter(([n]) => n === 'inbound.answer').map(([, i]) => (i as { askedBefore: boolean }).askedBefore)).toEqual([false, true]);
      await t.post('hangup');
      expect(await heard(t)).toBe(CALL_UUID);
    }
  });
});

describe('/hangup', () => {
  it('today\'s record first, then the inbound side hears of it; also when the record fails', async () => {
    for (const today of [undefined, new Error('x')]) {
      const t = setup({ today });
      const res = await t.post('hangup', { BillDuration: '5' });
      expect(res.body).toEqual({ ok: true });
      await vi.waitFor(() => expect(t.names()).toEqual(['today.hangup', 'inbound.hangup']));
    }
  });
  it('switched off, or on with a setting that does not work, it hears nothing', async () => {
    for (const inbound of [{ PHONE_INBOUND_BOT_ENABLED: 'off' }, { PHONE_INBOUND_SIP_USER: '' }, { PHONE_INBOUND_BARRIER_MS: 'x' }]) {
      const t = setup({ inbound });
      await t.post('hangup');
      await new Promise((r) => { setTimeout(r, 20); });
      expect(t.names()).toEqual(['today.hangup']);
    }
  });
});

it('no log line holds the key, the password, a number, a digest, an id, an address or XML', async () => {
  const { lines } = await withLogs(async () => {
    for (const answer of [
      { kind: 'bridge', sessionId: SESSION, attemptId: ATTEMPT }, { kind: 'bridge', sessionId: 'x', attemptId: ATTEMPT },
      { kind: 'greeting', greeting: 'open' }, { kind: 'invalid' }, new Error(`${CALLER} ${KEY}`),
    ] as Array<InboundAnswer | Error>) {
      await setup({ answer }).post('answer');
    }
    for (const result of ['answered', new Error(PASSWORD)] as Array<Result | Error>) {
      await setup({ result }).post('inbound-dial-result', { DialStatus: `busy ${FROM}`, DialHangupCause: `cause ${FROM}` });
    }
  });
  expect(lines.length).toBeGreaterThan(5);
  const text = lines.join('\n');
  for (const secret of [KEY, PASSWORD, 'trunkuser', FROM, LINE, DIGEST, SESSION, ATTEMPT, CALL_UUID, 'example', '<']) {
    expect(text).not.toContain(secret);
  }
});

it('the bridge XML escapes what comes from settings', () => {
  const xml = buildInboundBridgeXml({
    baseUrl: 'https://a.test/x&y', key: 'k', sipUser: 'u"', sipPassword: '<p>', sipSubdomain: 's', sessionId: SESSION, attemptId: ATTEMPT,
    ourLine: '+1"',
  })!;
  expect(xml).toContain('action="https://a.test/x&amp;y/k/inbound-dial-result#ct=2000&amp;');
  expect(xml).toContain('sipAuthUsername="u&quot;" sipAuthPassword="&lt;p&gt;"');
  expect(xml).not.toContain('callerId');
});
