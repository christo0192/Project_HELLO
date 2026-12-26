/**
 * The real parts, put together as the API does it: the default router, the settings from the environment, the
 * real database store, session port, rooms and dispatch. Only the outside is pretended (the database client,
 * the LiveKit SDK, the inbound server). Off: nothing of it is loaded. On: one whole call.
 */
import express from 'express';
import request from 'supertest';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { plivoV3Signature } from '../integrations/plivo-phone/verify.js';
import { BASE, CALL_UUID, FROM, KEY, LINE, MOUNT, SIGNING_TOKEN, withLogs } from './support/plivo-callback-cases.js';
import { agent, ATTEMPT, BOT, CANDIDATE, DIGEST, ENGAGEMENT, INBOUND_ENV, ROOM, SESSION } from './support/inbound-world.js';

const out = vi.hoisted(() => ({
  rpc: [] as Array<[string, Record<string, unknown>]>, from: [] as string[], answers: {} as Record<string, unknown>,
  loaded: 0, sdk: [] as string[], people: [] as unknown[], server: [] as string[], lookups: 0, configured: true,
}));
vi.mock('../lib/supabase.js', () => ({
  supabase: {
    rpc: async (name: string, args: Record<string, unknown>) => { out.rpc.push([name, args]); return { data: out.answers[name] ?? null, error: null }; },
    from: (table: string) => { out.from.push(table); throw new Error('not asked here'); },
  },
}));
vi.mock('../lib/phone-runtime/index.js', async (original) => {
  out.loaded += 1;
  return { ...(await original<object>()), createPhoneSessionPort: () => ({ ensureSession: async () => '11111111-0000-4000-8000-000000000000' }) };
});
vi.mock('../integrations/livekit-phone-inbound/server/index.js', () => ({
  phoneInboundServer: () => ({
    get configured() { return out.configured; },
    take: async () => { out.server.push('take'); return { claimed: true }; },
    waitRegistered: async () => { out.server.push('wait'); return 'registered'; },
    release: async () => { out.server.push('release'); },
    pilotDigests: () => { out.lookups += 1; return []; },
  }),
}));
vi.mock('livekit-server-sdk', () => ({
  RoomServiceClient: class {
    async createRoom(o: { name: string }) { out.sdk.push(`create ${o.name}`); }
    async listParticipants() { return out.people; }
    async listRooms() { out.sdk.push('rooms'); return []; }
    async deleteRoom(n: string) { out.sdk.push(`delete ${n}`); }
    async updateRoomMetadata() {}
  },
  AgentDispatchClient: class {
    async createDispatch(room: string, name: string) { out.sdk.push(`dispatch ${name} ${room}`); out.people = [agent('agent-new')]; }
  },
}));

// Every test loads the modules anew; on a busy machine that takes a while.
vi.setConfig({ testTimeout: 60_000 });

const OPEN = { status: 'ok', greeting: 'open', replay: false };
const saved = { ...process.env };
async function app(env: Record<string, string | undefined>) {
  vi.resetModules();
  for (const [k, v] of Object.entries({ ...INBOUND_ENV, PHONE_INBOUND_ALLOW_DIGESTS: DIGEST, ...env })) {
    if (v === undefined) delete process.env[k]; else process.env[k] = v;
  }
  const router = await import('../integrations/plivo-callback/router.js');
  const a = express();
  a.use(MOUNT, router.createPlivoCallbackRouter());
  // As after the start of the API: the parts are in memory (compiling them here takes longer than a caller is kept).
  const load = () => import('../integrations/plivo-callback/inbound-wiring.js');
  const params = { CallUUID: CALL_UUID, From: FROM, To: LINE };
  const post = (route: string) => request(a).post(`${MOUNT}/${KEY}/${route}`).type('form').send(params)
    .set('X-Plivo-Signature-V3', plivoV3Signature(SIGNING_TOKEN, `${BASE}/${KEY}/${route}`, params, 'n')).set('X-Plivo-Signature-V3-Nonce', 'n');
  return { post, load, prime: router.primePlivoCallbackAudio };
}
const names = (): string[] => out.rpc.map(([n]) => n);

beforeEach(() => {
  Object.assign(out, {
    rpc: [], from: [], loaded: 0, sdk: [], people: [], server: [], lookups: 0, configured: true,
    answers: {
      phone_callback_answer: OPEN,
      phone_inbound_answer: {
        status: 'ok', route: 'bot', replay: false, attempt_id: ATTEMPT, epoch: 7, engagement_id: ENGAGEMENT, candidate_id: CANDIDATE,
        role_id: null, existing_session_id: null,
      },
      phone_inbound_set_session: { status: 'ok' }, phone_inbound_mark_barrier: { status: 'ok' },
      end_phone_inbound_attempt_for_call: { status: 'ended', room_name: ROOM },
    },
  });
  // The gate looks at the clock: noon in India.
  vi.useFakeTimers({ now: new Date('2026-12-26T06:30:00Z'), toFake: ['Date', 'setInterval', 'clearInterval'] });
});
afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
  process.env = { ...saved };
});

describe('switched off', () => {
  it('one database call as before, no network call, and none of the new parts is even loaded', async () => {
    const network = vi.fn();
    vi.stubGlobal('fetch', network);
    for (const PHONE_INBOUND_BOT_ENABLED of [undefined, 'off']) {
      out.rpc = [];
      const { lines } = await withLogs(async () => {
        const t = await app({ PHONE_INBOUND_BOT_ENABLED });
        t.prime();
        expect((await t.post('answer')).text).toContain('<GetDigits');
        expect(names()).toEqual(['phone_callback_answer']);
        await t.post('hangup');
        expect(names()).toEqual(['phone_callback_answer', 'phone_callback_hangup']);
      });
      expect(lines).toEqual([]);
    }
    await vi.advanceTimersByTimeAsync(10 * 60_000);
    expect([out.loaded, out.sdk, out.server, out.lookups, out.from, network.mock.calls]).toEqual([0, [], [], 0, [], []]);
  });
  it('the clips for unknown callers are looked for only with both switches on', async () => {
    const network = vi.fn(async () => new Response(null, { status: 200 }));
    vi.stubGlobal('fetch', network);
    for (const [bot, clips, files] of [['off', 'on', 6], ['on', 'off', 6], ['on', 'on', 8]] as const) {
      network.mockClear();
      const t = await app({ PHONE_INBOUND_BOT_ENABLED: bot, PHONE_INBOUND_UNKNOWN_CLIPS: clips, PLIVO_CALLBACK_AUDIO_BASE_URL: 'https://audio.example.test' });
      if (bot === 'on') await t.load();
      t.prime();
      await vi.waitFor(() => expect(network).toHaveBeenCalledTimes(files), 20_000);
    }
  });
  it('the end of a bridge still works', async () => {
    const t = await app({ PHONE_INBOUND_BOT_ENABLED: 'off' });
    await t.load();
    expect((await t.post('inbound-dial-result')).text).toContain('<GetDigits');
    expect(names()).toEqual(['end_phone_inbound_attempt_for_call']);
    await vi.waitFor(() => expect(out.sdk).toEqual([`delete ${ROOM}`]), 20_000);
  });
});

describe('switched on', () => {
  it('one whole call: claim, session, room, bot, bridge; then the end after a conversation', async () => {
    const t = await app({});
    await t.load();
    const res = await t.post('answer');
    expect(res.text).toContain(`sip:${ROOM}@example-sub.india.sip.livekit.cloud`);
    expect(res.text).toContain(`action="${BASE}/${KEY}/inbound-dial-result#ct=2000`);
    expect(names()).toEqual(['phone_inbound_answer', 'phone_inbound_set_session', 'phone_inbound_mark_barrier']);
    expect(out.sdk).toEqual([`create ${ROOM}`, `dispatch phone-inbound ${ROOM}`]);
    expect(out.server).toEqual(['take', 'wait']);
    out.answers.end_phone_inbound_attempt_for_call = { status: 'answered' };
    expect((await t.post('inbound-dial-result')).text).toBe('<Response><Hangup/></Response>');
    await vi.waitFor(() => expect(names()).toContain('phone_inbound_mark_bridged'), 20_000);
    expect(out.sdk).toHaveLength(2);
  });
  it('a server that is not set up, or a broken setting: as switched off, one line for the setting', async () => {
    out.configured = false;
    const off = await app({});
    await off.load();
    expect((await off.post('answer')).text).toContain('<GetDigits');
    expect(names()).toEqual(['phone_callback_answer']);
    const { lines } = await withLogs(async () => {
      const t = await app({ PHONE_INBOUND_ANSWER_DEADLINE_MS: 'soon', PHONE_INBOUND_SIP_USER: '', PHONE_INBOUND_ALLOW_DIGESTS: 'x' });
      await t.load();
      t.prime();
      await vi.advanceTimersByTimeAsync(5 * 60_000);
      expect([vi.getTimerCount(), out.sdk]).toEqual([0, []]);
    });
    for (const code of ['inbound_timing_bad', 'inbound_settings_bad', 'inbound_allow_digest_bad']) {
      expect(lines.filter((l) => l.includes(code))).toHaveLength(1);
    }
  });
  it('no token for Plivo\'s signature: as switched off, with a code of its own', async () => {
    const { lines } = await withLogs(async () => {
      const t = await app({ PLIVO_AUTH_TOKEN: undefined });
      await t.load();
      t.prime();
      for (const route of ['answer', 'inbound-dial-result']) expect((await t.post(route)).text).toContain('<GetDigits');
      await t.post('hangup');
      await vi.advanceTimersByTimeAsync(5 * 60_000);
      expect([vi.getTimerCount(), out.sdk]).toEqual([0, []]);
    });
    expect(names()).toEqual(['phone_callback_answer', 'phone_callback_hangup']);
    expect(out.server).toEqual([]);
    expect(lines.filter((l) => l.includes('inbound_'))).toHaveLength(1);
    expect(lines.join('\n')).toContain('inbound_signature_missing');
  });
  it('the start loads the parts before the first caller, and looks at the rooms once a minute', async () => {
    const t = await app({});
    t.prime();
    t.prime();
    await vi.waitFor(() => expect(vi.getTimerCount()).toBe(1), 20_000);
    expect(out.sdk).toEqual([]);
    await vi.advanceTimersByTimeAsync(60_000);
    await vi.waitFor(() => expect(out.sdk).toEqual(['rooms']), 20_000);
    await vi.advanceTimersByTimeAsync(60_000);
    await vi.waitFor(() => expect(out.sdk).toEqual(['rooms', 'rooms']), 20_000);
  });
});

it('the pretend session is the one the tests expect', () => {
  expect(SESSION).toBe('11111111-0000-4000-8000-000000000000');
  expect(BOT.kind).toBe('bot');
});
