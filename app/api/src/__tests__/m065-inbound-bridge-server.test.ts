/**
 * The bridge of an inbound call with the REAL module of the inbound call server (the other bridge tests pretend
 * it). Only the outside is pretended: the database client, Fly's API and the LiveKit SDK.
 *
 * Off, or a caller who is not on the pilot list: no question to Fly and none to the database about the server.
 * A caller on the list: claimed, started once, sent to the bot only after the database says "registered".
 */
import express from 'express';
import request from 'supertest';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { plivoV3Signature } from '../integrations/plivo-phone/verify.js';
import { BASE, CALL_UUID, FROM, KEY, LINE, MOUNT, SIGNING_TOKEN } from './support/plivo-callback-cases.js';
import { agent, ATTEMPT, CALLER, CANDIDATE, DIGEST, ENGAGEMENT, INBOUND_ENV, ROOM } from './support/inbound-world.js';

type Answer = unknown | (() => unknown);
const out = vi.hoisted(() => ({
  log: [] as string[], args: {} as Record<string, Record<string, unknown>>, answers: {} as Record<string, unknown>, people: [] as unknown[],
}));
vi.mock('../lib/supabase.js', () => ({
  supabase: {
    rpc: (name: string, args: Record<string, unknown>) => {
      out.log.push(name);
      out.args[name] = args;
      const answer: Answer = out.answers[name];
      const p = Promise.resolve({ data: (typeof answer === 'function' ? answer() : answer) ?? null, error: null });
      return Object.assign(p, { abortSignal: () => p });
    },
    from: () => { throw new Error('not asked here'); },
  },
}));
vi.mock('../lib/phone-runtime/index.js', async (original) => ({
  ...(await original<object>()), createPhoneSessionPort: () => ({ ensureSession: async () => '11111111-0000-4000-8000-000000000000' }),
}));
vi.mock('livekit-server-sdk', () => ({
  RoomServiceClient: class {
    async createRoom() {}
    async listParticipants() { return out.people; }
    async listRooms() { return []; }
    async deleteRoom() { out.log.push('room deleted'); }
    async updateRoomMetadata() {}
  },
  AgentDispatchClient: class {
    async createDispatch(room: string, name: string) { out.log.push(`dispatch ${name} ${room}`); out.people = [agent('agent-new')]; }
  },
}));
vi.setConfig({ testTimeout: 60_000 });

const MACHINE = 'm00000000000000';
const START = `fly POST /v1/apps/example-inbound/machines/${MACHINE}/start`;
const saved = { ...process.env };
let stop: (() => Promise<void>) | undefined;

/** The API as it starts, with the server's settings set. `list`: what the pilot list in the database holds. */
async function app(env: Record<string, string | undefined>, list?: string[]) {
  vi.resetModules();
  const all = { ...INBOUND_ENV, PHONE_INBOUND_SERVER_APP: 'example-inbound', PHONE_INBOUND_FLY_TOKEN: 'fake', ...env };
  for (const [k, v] of Object.entries(all)) if (v === undefined) delete process.env[k]; else process.env[k] = v;
  const { inboundServerRuntime } = await import('../integrations/livekit-phone-inbound/server/runtime.js');
  if (list !== undefined) {
    out.answers.phone_inbound_pilot_digests = list;
    const runtime = inboundServerRuntime();
    runtime.start();
    stop = () => runtime.stop();
    await vi.waitFor(() => expect(runtime.server.pilotDigests()).toEqual(list), 20_000);
  }
  const router = await import('../integrations/plivo-callback/router.js');
  await import('../integrations/plivo-callback/inbound-wiring.js');
  const a = express();
  a.use(MOUNT, router.createPlivoCallbackRouter());
  out.log = [];
  const params = { CallUUID: CALL_UUID, From: FROM, To: LINE };
  return (route: string) => request(a).post(`${MOUNT}/${KEY}/${route}`).type('form').send(params)
    .set('X-Plivo-Signature-V3', plivoV3Signature(SIGNING_TOKEN, `${BASE}/${KEY}/${route}`, params, 'n')).set('X-Plivo-Signature-V3-Nonce', 'n');
}
/** Only what the call caused: the loops of the server read the pilot list and sweep by themselves. */
const LOOPS = ['phone_inbound_pilot_digests', 'claim_phone_sweep', 'phone_inbound_server_sweep', 'phone_inbound_server_fly_auth'];
const seen = (): string[] => out.log.filter((l) => !LOOPS.includes(l) && !/^fly GET /.test(l));
const count = (name: string): number => out.log.filter((l) => l === name).length;

beforeEach(() => {
  Object.assign(out, {
    log: [], args: {}, people: [],
    answers: {
      phone_callback_answer: { status: 'ok', greeting: 'open', replay: false },
      claim_phone_sweep: { status: 'held_by_other' },
      phone_inbound_wake: { status: 'claimed', machine_id: MACHINE },
      phone_inbound_server_claim: () => ({ machine_id: MACHINE, phase: out.log.includes(START) ? 'registered' : 'asleep' }),
      phone_inbound_answer: {
        status: 'ok', route: 'bot', replay: false, attempt_id: ATTEMPT, epoch: 7, engagement_id: ENGAGEMENT, candidate_id: CANDIDATE,
        role_id: null, existing_session_id: null,
      },
      phone_inbound_set_session: { status: 'ok' }, phone_inbound_mark_barrier: { status: 'ok' },
      end_phone_inbound_attempt_for_call: { status: 'ended', room_name: ROOM },
    },
  });
  vi.stubGlobal('fetch', vi.fn(async (url: string, init?: { method?: string }) => {
    out.log.push(`fly ${init?.method ?? 'GET'} ${new URL(url).pathname}`);
    return new Response('{}', { status: 200, headers: { 'content-type': 'application/json' } });
  }));
  // The gate looks at the clock: noon in India.
  vi.useFakeTimers({ now: new Date('2026-12-26T06:30:00Z'), toFake: ['Date', 'setInterval', 'clearInterval'] });
});
afterEach(async () => {
  vi.useRealTimers();
  await stop?.();
  stop = undefined;
  vi.unstubAllGlobals();
  process.env = { ...saved };
});

describe('no caller of the bot: the server is not asked for', () => {
  it('the switch is off: nothing goes to Fly, and no question about the server to the database', async () => {
    for (const PHONE_INBOUND_BOT_ENABLED of [undefined, 'off']) {
      const post = await app({ PHONE_INBOUND_BOT_ENABLED });
      expect((await post('answer')).text).toContain('<GetDigits');
      await post('hangup');
      expect(out.log).toEqual(['phone_callback_answer', 'phone_callback_hangup']);
    }
  });
  it('a caller who is not on the pilot list: the same', async () => {
    const post = await app({}, ['0'.repeat(64)]);
    expect((await post('answer')).text).toContain('<GetDigits');
    await post('hangup');
    expect(seen()).toEqual(['phone_callback_answer', 'phone_callback_hangup']);
  });
  it('the switch is on and the server has no token: the same', async () => {
    const post = await app({ PHONE_INBOUND_FLY_TOKEN: undefined, PHONE_INBOUND_ALLOW_DIGESTS: DIGEST });
    expect((await post('answer')).text).toContain('<GetDigits');
    expect(out.log).toEqual(['phone_callback_answer']);
  });
});

describe('a caller on the pilot list of the database', () => {
  it('claimed, started once, sent to the bot after "registered", put through', async () => {
    const post = await app({}, [DIGEST]);
    const res = await post('answer');
    expect(res.text).toContain(`sip:${ROOM}@example-sub.india.sip.livekit.cloud`);
    expect(out.args.phone_inbound_wake).toMatchObject({ p_call_uuid: CALL_UUID, p_from: CALLER });
    expect(out.args.phone_inbound_server_claim).toEqual({ p_call_uuid: CALL_UUID });
    expect([count('phone_inbound_wake'), count(START), count('phone_inbound_server_release')]).toEqual([1, 1, 0]);
    const at = (l: string): number => out.log.indexOf(l);
    expect(at(START)).toBeGreaterThan(at('phone_inbound_wake'));
    expect(at(`dispatch phone-inbound ${ROOM}`)).toBeGreaterThan(at(START));
    expect(at(`dispatch phone-inbound ${ROOM}`)).toBeGreaterThan(at('phone_inbound_server_claim'));
  });
  it('the claim was refused but the answer holds it: the wait sends the start', async () => {
    out.answers.phone_inbound_wake = { status: 'nonsense' };
    const post = await app({}, [DIGEST]);
    expect((await post('answer')).text).toContain(`sip:${ROOM}@`);
    expect(count(START)).toBe(1);
  });
  it('the database says "recorded": the server is given back, and nobody is sent to the bot', async () => {
    out.answers.phone_inbound_answer = { status: 'ok', route: 'recorded', greeting: 'open', bot_fallback: 'server_busy', replay: false };
    const post = await app({}, [DIGEST]);
    expect((await post('answer')).text).toContain('<GetDigits');
    await vi.waitFor(() => expect(count('phone_inbound_server_release')).toBe(1), 20_000);
    expect(out.args.phone_inbound_server_release).toEqual({ p_call_uuid: CALL_UUID });
    expect(seen().some((l) => l.startsWith('dispatch'))).toBe(false);
  });
  it('the bot is switched off in the database: Fly is not asked', async () => {
    out.answers.phone_inbound_wake = { status: 'refused' };
    out.answers.phone_inbound_answer = { status: 'ok', route: 'recorded', greeting: 'open', bot_fallback: 'bot_off', replay: false };
    const post = await app({}, [DIGEST]);
    expect((await post('answer')).text).toContain('<GetDigits');
    await vi.waitFor(() => expect(count('phone_inbound_server_release')).toBe(1), 20_000);
    expect(out.log.filter((l) => l.startsWith('fly POST'))).toEqual([]);
  });
  it('the caller hangs up while the server wakes: given back, no bot is sent', async () => {
    out.answers.phone_inbound_server_claim = () => (count('phone_inbound_server_release') > 0 ? null : { machine_id: MACHINE, phase: 'asleep' });
    const post = await app({}, [DIGEST]);
    const answer = post('answer').then((r) => r.text);
    await vi.waitFor(() => expect(count(START)).toBe(1), 20_000);
    await post('hangup');
    expect(await answer).toContain('<GetDigits');
    await vi.waitFor(() => expect(count('phone_inbound_server_release')).toBe(1), 20_000);
    expect(seen().some((l) => l.startsWith('dispatch'))).toBe(false);
  });
});
