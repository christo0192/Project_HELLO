/**
 * Slice 1, "Lexy tells the truth about the camera", tested independently of the builder (specification:
 * C:/tmp/lexy-vision/slice1-build-brief.md, API section): the R1_LEXY_CAMERA_TRUTH switch matrix on the
 * bind and on POST /presence, the watcher bearer, the strict body, the epoch fence (database lease, not
 * process memory), the relay (one reliable packet on topic r1presence to agent identities only, never a
 * broadcast), the agent-identity cache, no database client use, closed logs, a byte-identical bind with
 * the switch off, and that no phone module can reach the files this slice changed.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';
import express from 'express';
import request from 'supertest';
import { DataPacket_Kind } from 'livekit-server-sdk';
import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

// Any use of the real database client is recorded (and must never happen on these routes).
const db = vi.hoisted(() => {
  const touched: string[] = [];
  const handler: ProxyHandler<object> = {
    get(_target, prop) {
      if (prop === 'then') return undefined;
      touched.push(String(prop));
      return new Proxy(function client() {}, handler);
    },
    apply() {
      touched.push('call');
      return new Proxy(function client() {}, handler);
    },
  };
  return { touched, client: new Proxy(function client() {}, handler) };
});
vi.mock('../lib/supabase.js', () => ({ supabase: db.client, RESUME_BUCKET: 'resumes_v2' }));

import { createR1IntegrityInternalRouter } from '../routes/r1-integrity.js';
import { createFakeIntegrity, liveBooking, type FakeIntegrity } from './support/r1-integrity-fake-store.js';
import { createFakeJobs } from './support/r1-integrity-jobs-fake.js';
import {
  R1_LEXY_PRESENCE_AGENT_TTL_MS,
  R1_LEXY_PRESENCE_CACHE_MAX,
  createR1LexyPresenceRelay,
  r1LexyAgentIdentities,
  type R1LexyPresence,
  type R1LexyPresenceRelay,
  type R1LexyPresenceRelayOutcome,
  type R1LexyPresenceRoomClient,
} from '../lib/r1/meet/media-ports.js';
import { r1LexyCameraTruthEffective, r1LexyCameraTruthSwitch } from '../lib/r1/meet/integrity/switch.js';
import { R1IntegrityStoreError } from '../lib/r1/meet/integrity/store.js';
import { roomNameForSession } from '../lib/room-provisioning.js';
import type { LiveKitEndpoint } from '../lib/livekit-endpoints.js';
import type { R1RecordingConfig } from '../lib/r1/recording/config.js';

const SECRET = 'q'.repeat(48);
const BEARER = { Authorization: `Bearer ${SECRET}` };
const NOW = Date.parse('2026-12-14T10:45:00.000Z');
const PLAIN = liveBooking({ id: '7d000000-0000-4000-8000-00000000c001', sessionId: '7d000000-0000-4000-8000-00000000c003' });
const STAFF = liveBooking({ id: '7d000000-0000-4000-8000-00000000c101', sessionId: '7d000000-0000-4000-8000-00000000c103', staffTrial: true });
const ENDPOINT = { url: 'wss://lk.example.test', apiKey: 'k', apiSecret: 's', target: 'r1' } as LiveKitEndpoint;

type Log = { info: ReturnType<typeof vi.fn>; warn: ReturnType<typeof vi.fn>; error: ReturnType<typeof vi.fn> };
type RelayFake = { relay: ReturnType<typeof vi.fn>; counts: Record<string, number> };

let fake: FakeIntegrity;
let env: NodeJS.ProcessEnv;
let log: Log;
let relay: RelayFake;

function router(presenceRelay: R1LexyPresenceRelay = relay as unknown as R1LexyPresenceRelay, store = fake) {
  const server = express();
  server.use('/v1', express.json({ limit: '64kb' }), createR1IntegrityInternalRouter({
    store: store.store,
    push: vi.fn(async () => 'ok' as const) as never,
    participantEvents: async () => [],
    env,
    now: () => NOW,
    log: log as never,
    workerAuth: (_req, res) => { res.status(403).end(); },
    recordingConfig: () => ({ enabled: false, status: 'disabled' }) as unknown as R1RecordingConfig,
    objectStore: () => { throw new Error('unused'); },
    jobs: createFakeJobs(store).store,
    pin: async () => undefined,
    presenceRelay,
  }));
  return server;
}

function body(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return { booking_id: PLAIN.id, epoch: 1, seq: 1, face: 'present', faces: 1, video: 'on', why: 'ok', absent_ms: 0, ...overrides };
}

async function bindNew(app: express.Express, bookingId: string) {
  return request(app).post('/v1/bind').set(BEARER).send({ booking_id: bookingId, new_socket: true });
}

function setEnv(camera: string | undefined, extra: NodeJS.ProcessEnv = {}): void {
  for (const key of Object.keys(env)) delete env[key];
  Object.assign(env, { R1_MEET_INTEGRITY: 'on', R1_INTEGRITY_SERVICE_SECRET: SECRET }, extra);
  if (camera !== undefined) env.R1_LEXY_CAMERA_TRUTH = camera;
}

beforeEach(() => {
  fake = createFakeIntegrity();
  fake.bookings.set(PLAIN.id, PLAIN);
  fake.bookings.set(STAFF.id, STAFF);
  env = {};
  setEnv('on');
  log = { info: vi.fn(), warn: vi.fn(), error: vi.fn() };
  relay = { relay: vi.fn(async () => 'relayed'), counts: {} };
});

// ── the switch matrix ───────────────────────────────────────────────────────────────────────────

const SWITCH: Array<[string | undefined, 'off' | 'staff' | 'on', boolean]> = [
  [undefined, 'off', false],
  ['', 'off', false],
  ['   ', 'off', false],
  ['off', 'off', false],
  ['OFF', 'off', false],
  ['staff', 'staff', false],
  [' Staff ', 'staff', false],
  ['on', 'on', false],
  ['ON', 'on', false],
  [' on\n', 'on', false],
  ['observe', 'off', true],
  ['true', 'off', true],
  ['1', 'off', true],
  ['yes', 'off', true],
  ['on staff', 'off', true],
  ['0n', 'off', true],
];

describe('R1_LEXY_CAMERA_TRUTH: the switch matrix', () => {
  it.each(SWITCH)('the reading of %j is %s (invalid: %s)', (value, setting, invalid) => {
    expect(r1LexyCameraTruthSwitch(value === undefined ? {} : { R1_LEXY_CAMERA_TRUTH: value })).toEqual({ setting, invalid });
  });

  it('never throws on a hostile environment', () => {
    const hostile = new Proxy({}, { get() { throw new Error('no'); } }) as NodeJS.ProcessEnv;
    expect(r1LexyCameraTruthSwitch(hostile)).toEqual({ setting: 'off', invalid: true });
    expect(r1LexyCameraTruthSwitch({ R1_LEXY_CAMERA_TRUTH: 5 as unknown as string })).toEqual({ setting: 'off', invalid: true });
  });

  it('is effective for on (every booking), staff (staff trials only), and never for off', () => {
    for (const staff of [true, false]) {
      expect(r1LexyCameraTruthEffective('on', staff)).toBe(true);
      expect(r1LexyCameraTruthEffective('staff', staff)).toBe(staff);
      expect(r1LexyCameraTruthEffective('off', staff)).toBe(false);
    }
  });

  for (const [value, setting, invalid] of SWITCH) {
    for (const booking of [PLAIN, STAFF]) {
      const effective = setting === 'on' || (setting === 'staff' && booking.staffTrial);
      it(`switch ${JSON.stringify(value)}, ${booking.staffTrial ? 'staff' : 'ordinary'} booking: bind presence ${effective}, route ${effective ? 200 : 404}`, async () => {
        setEnv(value);
        const app = router();
        const bound = await bindNew(app, booking.id);
        expect(bound.status).toBe(200);
        if (effective) expect(bound.body.presence).toBe(true);
        else expect(Object.prototype.hasOwnProperty.call(bound.body, 'presence')).toBe(false);

        fake.calls.length = 0;
        const res = await request(app).post('/v1/presence').set(BEARER).send(body({ booking_id: booking.id }));
        expect(res.status).toBe(effective ? 200 : 404);
        expect(res.headers['cache-control']).toBe('no-store');
        if (effective) {
          expect(res.body).toEqual({ relayed: true });
          expect(relay.relay).toHaveBeenCalledTimes(1);
        } else {
          expect(res.body).toEqual({ error: 'not_found' });
          expect(relay.relay).not.toHaveBeenCalled();
          // off reads nothing at all; staff for an ordinary booking had to read the booking only
          expect(fake.calls).toEqual(setting === 'off' ? [] : ['booking']);
        }
        if (invalid) {
          expect(log.error).toHaveBeenCalledWith({ error_category: 'r1_lexy_camera_truth_invalid' });
          // the alert is the closed word alone: the value itself is never logged
          for (const [entry] of log.error.mock.calls) expect(entry).toEqual({ error_category: 'r1_lexy_camera_truth_invalid' });
        } else {
          expect(log.error).not.toHaveBeenCalled();
        }
      });
    }
  }

  it('off answers 404 before authentication: no bearer, a wrong bearer, even no secret configured', async () => {
    for (const camera of [undefined, 'off', 'garbage']) {
      setEnv(camera);
      const app = router();
      for (const headers of [{}, { Authorization: 'Bearer nope' }, BEARER, { Authorization: `Bearer ${'x'.repeat(48)}` }]) {
        const res = await request(app).post('/v1/presence').set(headers).send(body());
        expect(res.status).toBe(404);
        expect(res.body).toEqual({ error: 'not_found' });
      }
      setEnv(camera, { R1_INTEGRITY_SERVICE_SECRET: '' });
      expect((await request(router()).post('/v1/presence').send(body())).status).toBe(404);
      // nor a garbage body: the switch is first
      expect((await request(router()).post('/v1/presence').set(BEARER).send({ nonsense: true })).status).toBe(404);
    }
    expect(fake.calls).toEqual([]);
    expect(relay.relay).not.toHaveBeenCalled();
  });

  it('staff with an ordinary booking cannot be refused before authentication (the booking must be read): 401 without the bearer, 404 with it', async () => {
    setEnv('staff');
    const app = router();
    await bindNew(app, PLAIN.id);
    fake.calls.length = 0;
    expect((await request(app).post('/v1/presence').send(body())).status).toBe(401);
    expect(fake.calls).toEqual([]);
    expect((await request(app).post('/v1/presence').set(BEARER).send(body())).status).toBe(404);
  });

  it('is read per request: one router follows the environment as it changes', async () => {
    const app = router();
    await bindNew(app, PLAIN.id);
    expect((await request(app).post('/v1/presence').set(BEARER).send(body())).status).toBe(200);
    env.R1_LEXY_CAMERA_TRUTH = 'off';
    expect((await request(app).post('/v1/presence').set(BEARER).send(body({ seq: 2 }))).status).toBe(404);
    expect('presence' in (await request(app).post('/v1/bind').set(BEARER).send({ booking_id: PLAIN.id, epoch: 1 })).body).toBe(false);
    env.R1_LEXY_CAMERA_TRUTH = 'staff';
    expect((await request(app).post('/v1/presence').set(BEARER).send(body({ seq: 3 }))).status).toBe(404);
    env.R1_LEXY_CAMERA_TRUTH = 'on';
    expect((await request(app).post('/v1/presence').set(BEARER).send(body({ seq: 4 }))).status).toBe(200);
    expect(relay.relay).toHaveBeenCalledTimes(2);
  });

  it('the integrity master switch still rules: off is 404 everywhere, staff refuses an ordinary booking, observe works', async () => {
    setEnv('on', { R1_MEET_INTEGRITY: 'off' });
    expect((await request(router()).post('/v1/presence').set(BEARER).send(body())).status).toBe(404);
    setEnv('on', { R1_MEET_INTEGRITY: 'staff' });
    let app = router();
    expect((await bindNew(app, PLAIN.id)).status).toBe(404);
    expect((await request(app).post('/v1/presence').set(BEARER).send(body())).status).toBe(404);
    setEnv('on', { R1_MEET_INTEGRITY: 'observe' });
    app = router();
    expect((await bindNew(app, PLAIN.id)).body.presence).toBe(true);
    expect((await request(app).post('/v1/presence').set(BEARER).send(body())).status).toBe(200);
  });
});

// ── the bearer ──────────────────────────────────────────────────────────────────────────────────

describe('POST /presence: the watcher bearer', () => {
  it.each([
    ['missing', {}],
    ['wrong, same length', { Authorization: `Bearer ${'z'.repeat(48)}` }],
    ['wrong, shorter', { Authorization: 'Bearer short' }],
    ['wrong, longer', { Authorization: `Bearer ${SECRET}x` }],
    ['lower-case scheme', { Authorization: `bearer ${SECRET}` }],
    ['basic', { Authorization: `Basic ${SECRET}` }],
    ['bare secret', { Authorization: SECRET }],
    ['a second token', { Authorization: `Bearer ${SECRET} ${SECRET}` }],
    ['worker bearer header name', { 'X-Worker-Token': SECRET }],
  ])('%s is 401 with no body, nothing read, nothing relayed', async (_name, headers) => {
    const app = router();
    await bindNew(app, PLAIN.id);
    fake.calls.length = 0;
    const res = await request(app).post('/v1/presence').set(headers as Record<string, string>).send(body());
    expect(res.status).toBe(401);
    expect(res.text).toBe('');
    expect(fake.calls).toEqual([]);
    expect(relay.relay).not.toHaveBeenCalled();
  });

  it('the right bearer is 200', async () => {
    const app = router();
    await bindNew(app, PLAIN.id);
    expect((await request(app).post('/v1/presence').set(BEARER).send(body())).status).toBe(200);
  });

  it('a secret shorter than 32 characters fails closed with 503', async () => {
    setEnv('on', { R1_INTEGRITY_SERVICE_SECRET: 'a'.repeat(31) });
    const res = await request(router()).post('/v1/presence').set({ Authorization: `Bearer ${'a'.repeat(31)}` }).send(body());
    expect(res.status).toBe(503);
    expect(res.body).toEqual({ error: 'integrity_auth_not_configured' });
    expect(relay.relay).not.toHaveBeenCalled();
  });
});

// ── the strict body ─────────────────────────────────────────────────────────────────────────────

describe('POST /presence: the strict body', () => {
  const REFUSED: Array<[string, Record<string, unknown>, string]> = [
    ['unknown key', { extra: 1 }, 'extra'],
    ['a timestamp key', { at: '2026-12-14T10:45:00.000Z' }, 'at'],
    ['a frame', { jpeg: 'AAAA' }, 'jpeg'],
    ['a name', { name: 'Jane' }, 'name'],
    ['booking_id upper case', { booking_id: PLAIN.id.toUpperCase() }, 'booking_id'],
    ['booking_id number', { booking_id: 7 }, 'booking_id'],
    ['booking_id null', { booking_id: null }, 'booking_id'],
    ['epoch 0', { epoch: 0 }, 'epoch'],
    ['epoch negative', { epoch: -1 }, 'epoch'],
    ['epoch fraction', { epoch: 1.5 }, 'epoch'],
    ['epoch string', { epoch: '1' }, 'epoch'],
    ['epoch boolean', { epoch: true }, 'epoch'],
    ['epoch above 1e6', { epoch: 1_000_001 }, 'epoch'],
    ['epoch huge', { epoch: 1e21 }, 'epoch'],
    ['seq 0', { seq: 0 }, 'seq'],
    ['seq negative', { seq: -1 }, 'seq'],
    ['seq fraction', { seq: 2.5 }, 'seq'],
    ['seq string', { seq: '2' }, 'seq'],
    ['seq boolean', { seq: true }, 'seq'],
    ['seq null', { seq: null }, 'seq'],
    ['seq above 2e9', { seq: 2_000_000_001 }, 'seq'],
    ['seq past the safe integers', { seq: Number.MAX_SAFE_INTEGER + 2 }, 'seq'],
    ['seq huge', { seq: 1e300 }, 'seq'],
    ['face unknown word', { face: 'maybe' }, 'face'],
    ['face capitalised', { face: 'Present' }, 'face'],
    ['face empty', { face: '' }, 'face'],
    ['face number', { face: 1 }, 'face'],
    ['faces negative', { faces: -1 }, 'faces'],
    ['faces 33', { faces: 33 }, 'faces'],
    ['faces fraction', { faces: 1.5 }, 'faces'],
    ['faces string', { faces: '1' }, 'faces'],
    ['faces huge', { faces: 1e300 }, 'faces'],
    ['video off', { video: 'off' }, 'video'],
    ['video boolean', { video: true }, 'video'],
    ['why camera', { why: 'camera' }, 'why'],
    ['why null', { why: null }, 'why'],
    ['absent_ms negative', { absent_ms: -1 }, 'absent_ms'],
    ['absent_ms above a day', { absent_ms: 86_400_001 }, 'absent_ms'],
    ['absent_ms fraction', { absent_ms: 0.5 }, 'absent_ms'],
    ['absent_ms string', { absent_ms: '0' }, 'absent_ms'],
    ['absent_ms huge', { absent_ms: 1e300 }, 'absent_ms'],
  ];

  it.each(REFUSED)('%s is 400 naming the field, nothing relayed', async (_name, over, field) => {
    const app = router();
    await bindNew(app, PLAIN.id);
    const res = await request(app).post('/v1/presence').set(BEARER).send(body(over));
    expect(res.status).toBe(400);
    expect(res.body).toEqual({ error: 'invalid_request', field });
    expect(relay.relay).not.toHaveBeenCalled();
  });

  it.each(['booking_id', 'epoch', 'seq', 'face', 'faces', 'video', 'why', 'absent_ms'])('a missing %s is 400', async (field) => {
    const app = router();
    await bindNew(app, PLAIN.id);
    const sent = body();
    delete sent[field];
    const res = await request(app).post('/v1/presence').set(BEARER).send(sent);
    expect(res.status).toBe(400);
    expect(res.body).toEqual({ error: 'invalid_request', field });
  });

  it('a __proto__ or constructor key is refused, never merged', async () => {
    const app = router();
    await bindNew(app, PLAIN.id);
    for (const raw of [
      '{"booking_id":"' + PLAIN.id + '","epoch":1,"seq":1,"face":"present","faces":1,"video":"on","why":"ok","absent_ms":0,"__proto__":{"relayed":true}}',
      '{"booking_id":"' + PLAIN.id + '","epoch":1,"seq":1,"face":"present","faces":1,"video":"on","why":"ok","absent_ms":0,"constructor":{}}',
    ]) {
      const res = await request(app).post('/v1/presence').set(BEARER).set('Content-Type', 'application/json').send(raw);
      expect(res.status).toBe(400);
    }
    expect(relay.relay).not.toHaveBeenCalled();
  });

  it('a body that is not an object is refused', async () => {
    const app = router();
    await bindNew(app, PLAIN.id);
    for (const raw of ['[]', '[{"booking_id":"x"}]', '{}', 'null']) {
      const res = await request(app).post('/v1/presence').set(BEARER).set('Content-Type', 'application/json').send(raw);
      expect(res.status, raw).toBe(400);
    }
    expect(relay.relay).not.toHaveBeenCalled();
  });

  it('accepts every legal word and the exact bounds', async () => {
    const app = router();
    await bindNew(app, PLAIN.id);
    let seq = 1;
    const legal: Array<Record<string, unknown>> = [
      ...['present', 'absent', 'unknown'].map((face) => ({ face })),
      ...['on', 'stalled', 'unknown'].map((video) => ({ video })),
      ...['ok', 'speaker_view', 'lag', 'stalled'].map((why) => ({ why })),
      { faces: 0 }, { faces: 32 }, { absent_ms: 0 }, { absent_ms: 86_400_000 }, { seq: 2_000_000_000 },
    ];
    for (const over of legal) {
      const res = await request(app).post('/v1/presence').set(BEARER).send(body({ seq: seq++, ...over }));
      expect(res.status, JSON.stringify(over)).toBe(200);
    }
    expect(relay.relay).toHaveBeenCalledTimes(legal.length);
    // the relay receives the parsed body as sent
    expect(relay.relay.mock.calls.at(-1)![2]).toMatchObject({ seq: 2_000_000_000 });
  });
});

// ── the epoch fence ─────────────────────────────────────────────────────────────────────────────

describe('POST /presence: the epoch fence', () => {
  it('no lease is 409; the current epoch is 200; an older one 409; one above the lease 409', async () => {
    const app = router();
    const post = (epoch: number, seq = 1) => request(app).post('/v1/presence').set(BEARER).send(body({ epoch, seq }));
    expect((await post(1)).body).toEqual({ error: 'stale_epoch' });
    await bindNew(app, PLAIN.id);
    expect((await post(1)).status).toBe(200);
    expect((await post(1, 2)).status).toBe(200); // equal is accepted, again
    await bindNew(app, PLAIN.id); // epoch 2 becomes the fence
    const older = await post(1, 3);
    expect(older.status).toBe(409);
    expect(older.body).toEqual({ error: 'stale_epoch' });
    expect((await post(2)).status).toBe(200);
    // a newer epoch than the lease cannot exist without a bind: refused, not adopted
    expect((await post(3)).status).toBe(409);
    expect((await post(2, 2)).status).toBe(200);
    expect(relay.relay).toHaveBeenCalledTimes(4);
    expect(relay.relay.mock.calls.map((c) => c[2].epoch)).toEqual([1, 1, 2, 2]);
  });

  it('a lease held by another bot is 409', async () => {
    const app = router();
    await bindNew(app, PLAIN.id);
    fake.bindings.set(PLAIN.id, { epoch: 1, recallBotId: '7d000000-0000-4000-8000-00000000dead' });
    expect((await request(app).post('/v1/presence').set(BEARER).send(body())).status).toBe(409);
    expect(relay.relay).not.toHaveBeenCalled();
  });

  it('is the database lease, not process memory: two API machines agree', async () => {
    const machineA = router();
    const machineB = router();
    await bindNew(machineA, PLAIN.id);
    await bindNew(machineA, PLAIN.id); // epoch 2, bound on A only
    // B never saw a bind, and still refuses the old epoch and accepts the new one
    expect((await request(machineB).post('/v1/presence').set(BEARER).send(body({ epoch: 1 }))).status).toBe(409);
    expect((await request(machineB).post('/v1/presence').set(BEARER).send(body({ epoch: 2 }))).status).toBe(200);
    // and A, after a bind on B, follows B
    await bindNew(machineB, PLAIN.id); // epoch 3
    expect((await request(machineA).post('/v1/presence').set(BEARER).send(body({ epoch: 2, seq: 9 }))).status).toBe(409);
    expect((await request(machineA).post('/v1/presence').set(BEARER).send(body({ epoch: 3, seq: 1 }))).status).toBe(200);
  });

  it('bookings with no bot or past the call are 404 (the watcher stops for them); no session yet is 409 no_session (it holds)', async () => {
    const noSession = liveBooking({ id: '7d000000-0000-4000-8000-00000000e001', sessionId: null });
    const cases = [
      liveBooking({ id: '7d000000-0000-4000-8000-00000000e002', recallBotId: null }),
      liveBooking({ id: '7d000000-0000-4000-8000-00000000e003', status: 'completed' }),
    ];
    const app = router();
    for (const b of [noSession, ...cases]) fake.bookings.set(b.id, b);
    for (const b of cases) {
      expect((await request(app).post('/v1/presence').set(BEARER).send(body({ booking_id: b.id }))).status).toBe(404);
    }
    expect((await request(app).post('/v1/presence').set(BEARER).send(body({ booking_id: '7d000000-0000-4000-8000-00000000ffff' }))).status).toBe(404);
    expect((await bindNew(app, noSession.id)).status).toBe(200);
    const held = await request(app).post('/v1/presence').set(BEARER).send(body({ booking_id: noSession.id }));
    expect(held.status).toBe(409);
    expect(held.body).toEqual({ error: 'no_session' });
    expect(relay.relay).not.toHaveBeenCalled();
  });
});

// ── the route's answers for every relay outcome ────────────────────────────────────────────────

describe('POST /presence: the answer never becomes a 5xx storm', () => {
  it.each<[R1LexyPresenceRelayOutcome, boolean]>([
    ['relayed', true], ['no_agent', false], ['no_room', false], ['unconfigured', false], ['failed', false],
  ])('%s answers 200 {relayed: %s}', async (outcome, relayed) => {
    relay.relay.mockResolvedValue(outcome);
    const app = router();
    await bindNew(app, PLAIN.id);
    for (let seq = 1; seq <= 30; seq += 1) {
      const res = await request(app).post('/v1/presence').set(BEARER).send(body({ seq }));
      expect(res.status).toBe(200);
      expect(res.body).toEqual({ relayed });
    }
  });

  it('a real relay whose send fails or hangs answers 200 relayed:false, quickly', async () => {
    const rooms = {
      listParticipants: vi.fn(async () => [{ identity: 'agent-AJ_1', kind: 4 }]),
      sendData: vi.fn(async () => { throw new Error('twirp 503'); }),
    };
    const real = createR1LexyPresenceRelay({ now: () => NOW, endpoint: () => ENDPOINT, rooms: () => rooms as unknown as R1LexyPresenceRoomClient, timeoutMs: 40 });
    const app = router(real);
    await bindNew(app, PLAIN.id);
    let res = await request(app).post('/v1/presence').set(BEARER).send(body());
    expect(res.status).toBe(200);
    expect(res.body).toEqual({ relayed: false });
    rooms.sendData.mockImplementation(() => new Promise(() => undefined));
    const started = Date.now();
    res = await request(app).post('/v1/presence').set(BEARER).send(body({ seq: 2 }));
    expect(res.status).toBe(200);
    expect(res.body).toEqual({ relayed: false });
    expect(Date.now() - started).toBeLessThan(2_000);
    expect(real.counts.failed).toBe(2);
  });

  it('a store failure is a closed 503, never a relay', async () => {
    const app = router();
    await bindNew(app, PLAIN.id);
    fake.failWith = new R1IntegrityStoreError('read_failed');
    const res = await request(app).post('/v1/presence').set(BEARER).send(body());
    expect(res.status).toBe(503);
    expect(res.body).toEqual({ error: 'service_unavailable' });
    expect(relay.relay).not.toHaveBeenCalled();
  });
});

// ── logs ────────────────────────────────────────────────────────────────────────────────────────

describe('POST /presence: logs', () => {
  it('a relayed packet logs once per epoch (seq 1) and a drop at most about once a minute', async () => {
    const app = router();
    await bindNew(app, PLAIN.id);
    for (let seq = 1; seq <= 3; seq += 1) await request(app).post('/v1/presence').set(BEARER).send(body({ seq, face: 'absent', faces: 0, absent_ms: seq * 500 }));
    expect(log.info.mock.calls).toEqual([[{ error_category: 'r1_lexy_presence_relayed', error_type: 'absent' }]]);
    relay.relay.mockResolvedValue('no_agent');
    for (let seq = 1; seq <= 25; seq += 1) await request(app).post('/v1/presence').set(BEARER).send(body({ seq }));
    const drops = log.warn.mock.calls.map((c) => c[0]);
    expect(drops).toHaveLength(4); // seq 1, 2, 12, 24
    expect(drops.every((d) => d.error_category === 'r1_lexy_presence_dropped' && d.error_type === 'no_agent')).toBe(true);
  });

  it('carries only closed words: no ids, names, rooms, identities or packet text', async () => {
    const rooms = {
      listParticipants: vi.fn(async () => [
        { identity: 'meet-7d000000', kind: 0, name: 'Jane Candidate', metadata: '{"email":"jane@example.com"}' },
        { identity: 'agent-AJ_secret', kind: 4, name: 'Lexy' },
      ]),
      sendData: vi.fn(async () => undefined),
    };
    const real = createR1LexyPresenceRelay({ now: () => NOW, endpoint: () => ENDPOINT, rooms: () => rooms as unknown as R1LexyPresenceRoomClient });
    const app = router(real);
    await bindNew(app, PLAIN.id);
    for (let seq = 1; seq <= 14; seq += 1) {
      if (seq === 6) rooms.sendData.mockRejectedValue(new Error('room screening-' + PLAIN.sessionId + ' gone'));
      await request(app).post('/v1/presence').set(BEARER).send(body({ seq, face: 'absent', faces: 0, absent_ms: 1234 }));
    }
    const all = [...log.info.mock.calls, ...log.warn.mock.calls, ...log.error.mock.calls].map((c) => c[0] as Record<string, unknown>);
    expect(all.length).toBeGreaterThan(0);
    for (const entry of all) {
      expect(Object.keys(entry).every((k) => k === 'error_category' || k === 'error_type')).toBe(true);
      for (const value of Object.values(entry)) expect(String(value)).toMatch(/^[a-z][a-z0-9_]{0,63}$/);
    }
    const text = JSON.stringify(all);
    for (const secret of [PLAIN.id, PLAIN.sessionId!, roomNameForSession(PLAIN.sessionId!), 'agent-AJ_secret', 'Jane', 'jane@example.com', '1234', SECRET]) {
      expect(text).not.toContain(secret);
    }
  });
});

// ── no database client ──────────────────────────────────────────────────────────────────────────

describe('POST /presence: no database client', () => {
  it('neither the database client nor any store write is used, switch on or off', async () => {
    const app = router();
    await bindNew(app, PLAIN.id);
    fake.calls.length = 0;
    db.touched.length = 0;
    for (let seq = 1; seq <= 5; seq += 1) {
      expect((await request(app).post('/v1/presence').set(BEARER).send(body({ seq }))).status).toBe(200);
    }
    env.R1_LEXY_CAMERA_TRUTH = 'off';
    expect((await request(app).post('/v1/presence').set(BEARER).send(body({ seq: 6 }))).status).toBe(404);
    expect(db.touched).toEqual([]);
    expect([...new Set(fake.calls)].sort()).toEqual(['binding', 'booking']);
  });

  it('the production relay uses the room service only (no database), and the router built without a relay seam does not touch the client', async () => {
    db.touched.length = 0;
    const app = router(createR1LexyPresenceRelay({ endpoint: () => ({ ...ENDPOINT, apiKey: '' }) }));
    await bindNew(app, PLAIN.id);
    const res = await request(app).post('/v1/presence').set(BEARER).send(body());
    expect(res.body).toEqual({ relayed: false });
    expect(db.touched).toEqual([]);
  });
});

// ── the bind, unchanged with the switch off ────────────────────────────────────────────────────

describe('the bind with the switch off is what it was before the slice', () => {
  const LEGACY_KEYS = [
    'booking_id', 'epoch', 'recall_bot_id', 'bot_participant_id', 'session_id', 'round_id', 'mode', 'video', 'capture',
    'postcall', 'ruleset_version', 'rules', 'candidate_map', 'interventions',
  ];

  it('off, unset, garbage and staff-for-an-ordinary-booking give the same bytes as on, without the presence key', async () => {
    const app = router();
    await bindNew(app, PLAIN.id);
    const rebind = async () => request(app).post('/v1/bind').set(BEARER).send({ booking_id: PLAIN.id, epoch: 1 });
    env.R1_LEXY_CAMERA_TRUTH = 'on';
    const on = await rebind();
    expect(on.body.presence).toBe(true);
    const { presence: _presence, ...onWithout } = on.body as Record<string, unknown>;
    for (const camera of [undefined, '', 'off', 'garbage', 'staff']) {
      if (camera === undefined) delete env.R1_LEXY_CAMERA_TRUTH;
      else env.R1_LEXY_CAMERA_TRUTH = camera;
      const off = await rebind();
      expect(off.status).toBe(200);
      expect(off.text).toBe(JSON.stringify(onWithout));
      expect(Object.keys(off.body)).toEqual(LEGACY_KEYS);
      expect(off.headers['cache-control']).toBe(on.headers['cache-control']);
    }
  });

  it('presence is literally true when present (never a string or a number)', async () => {
    const app = router();
    const res = await bindNew(app, PLAIN.id);
    expect(res.text).toContain('"presence":true}');
    expect(Object.keys(res.body)).toEqual([...LEGACY_KEYS, 'presence']);
  });
});

// ── the relay ───────────────────────────────────────────────────────────────────────────────────

describe('the presence relay', () => {
  const P: R1LexyPresence = { epoch: 1, seq: 1, face: 'present', faces: 1, video: 'on', why: 'ok', absent_ms: 0 };
  let clock: number;
  let byRoom: Map<string, unknown[]>;
  let rooms: { listParticipants: ReturnType<typeof vi.fn>; sendData: ReturnType<typeof vi.fn> };

  function make(timeoutMs?: number) {
    return createR1LexyPresenceRelay({
      now: () => clock,
      endpoint: () => ENDPOINT,
      rooms: () => rooms as unknown as R1LexyPresenceRoomClient,
      ...(timeoutMs === undefined ? {} : { timeoutMs }),
    });
  }

  const ROOM_A = roomNameForSession(PLAIN.sessionId!);
  const ROOM_B = roomNameForSession(STAFF.sessionId!);

  beforeEach(() => {
    clock = 5_000_000;
    byRoom = new Map<string, unknown[]>([
      [ROOM_A, [
        { identity: 'meet-7d000000', kind: 0, name: 'Jane Candidate' },
        { identity: 'EG_recorder', kind: 2 },
        { identity: 'IN_ingress', kind: 1 },
        { identity: 'sip_caller', kind: 3 },
        { identity: 'EG_json', kind: 'EGRESS' },
        { identity: 'std_json', kind: 'STANDARD' },
        { identity: 'agent-AJ_A', kind: 4 },
        { identity: '', kind: 4 },
        { identity: 42, kind: 4 },
        { kind: 4 },
        null,
        'agent-string',
        { identity: 'agent-four-string', kind: '4' },
      ]],
      [ROOM_B, [{ identity: 'meet-7d000000', kind: 0 }, { identity: 'agent-AJ_B', kind: 'AGENT' }]],
    ]);
    rooms = {
      listParticipants: vi.fn(async (room: string) => byRoom.get(room) ?? []),
      sendData: vi.fn(async () => undefined),
    };
  });

  it('agent identities only: never the candidate, the bridge, the recorder, ingress or SIP', () => {
    expect(r1LexyAgentIdentities(byRoom.get(ROOM_A))).toEqual(['agent-AJ_A']);
    expect(r1LexyAgentIdentities(undefined)).toEqual([]);
    expect(r1LexyAgentIdentities({ identity: 'agent', kind: 4 })).toEqual([]);
  });

  it('exactly one reliable send on r1presence, to the session room, addressed to the agent only, with the pinned packet', async () => {
    const r = make();
    expect(await r.relay(PLAIN.id, PLAIN.sessionId!, { ...P, face: 'absent', faces: 0, absent_ms: 7_000, seq: 9 })).toBe('relayed');
    expect(rooms.sendData).toHaveBeenCalledTimes(1);
    const [room, data, kind, options] = rooms.sendData.mock.calls[0]!;
    expect(room).toBe(ROOM_A);
    expect(kind).toBe(DataPacket_Kind.RELIABLE);
    expect(options).toEqual({ topic: 'r1presence', destinationIdentities: ['agent-AJ_A'] });
    const packet = JSON.parse(new TextDecoder().decode(data as Uint8Array));
    expect(packet).toEqual({ v: 1, kind: 'presence', epoch: 1, seq: 9, face: 'absent', faces: 0, video: 'on', why: 'ok', absent_ms: 7_000 });
    const text = new TextDecoder().decode(data as Uint8Array);
    for (const id of [PLAIN.id, PLAIN.sessionId!, 'Jane']) expect(text).not.toContain(id);
  });

  it('the room comes from the session id, lower-cased, at every relay', async () => {
    const r = make();
    await r.relay(PLAIN.id, PLAIN.sessionId!.toUpperCase(), P);
    expect(rooms.listParticipants).toHaveBeenCalledWith(ROOM_A);
    expect(rooms.sendData.mock.calls[0]![0]).toBe(ROOM_A);
  });

  it('no agent in the room: no send at all (never an empty or missing destination list), counted', async () => {
    byRoom.set(ROOM_A, [{ identity: 'meet-7d000000', kind: 0 }, { identity: 'EG_recorder', kind: 2 }, { identity: '', kind: 4 }]);
    const r = make();
    for (let seq = 1; seq <= 5; seq += 1) expect(await r.relay(PLAIN.id, PLAIN.sessionId!, { ...P, seq })).toBe('no_agent');
    rooms.listParticipants.mockResolvedValueOnce(undefined as never);
    expect(await r.relay(PLAIN.id, PLAIN.sessionId!, { ...P, seq: 6 })).toBe('no_agent');
    expect(rooms.sendData).not.toHaveBeenCalled();
    expect(r.counts.no_agent).toBe(6);
    // and an agent arriving is found at the next post (an empty room is never cached)
    byRoom.set(ROOM_A, [{ identity: 'agent-late', kind: 4 }]);
    expect(await r.relay(PLAIN.id, PLAIN.sessionId!, { ...P, seq: 7 })).toBe('relayed');
    expect(rooms.sendData.mock.calls[0]![3]).toEqual({ topic: 'r1presence', destinationIdentities: ['agent-late'] });
  });

  it('every send names destinations: across many relays, outcomes and rooms', async () => {
    const r = make();
    for (let i = 0; i < 40; i += 1) {
      if (i % 7 === 3) rooms.sendData.mockRejectedValueOnce(new Error('x'));
      clock += 9_000;
      await r.relay(i % 2 ? PLAIN.id : STAFF.id, i % 2 ? PLAIN.sessionId! : STAFF.sessionId!, { ...P, seq: i + 1 });
    }
    for (const call of rooms.sendData.mock.calls) {
      const options = call[3] as { destinationIdentities?: string[]; topic?: string };
      expect(options.topic).toBe('r1presence');
      expect(Array.isArray(options.destinationIdentities) && options.destinationIdentities.length > 0).toBe(true);
      expect(options.destinationIdentities!.every((id) => id.startsWith('agent-'))).toBe(true);
    }
  });

  it('a listing or a send that hangs is cut at the timeout and counted as failed', async () => {
    const r = make(25);
    rooms.listParticipants.mockImplementationOnce(() => new Promise(() => undefined));
    expect(await r.relay(PLAIN.id, PLAIN.sessionId!, P)).toBe('failed');
    rooms.sendData.mockImplementationOnce(() => new Promise(() => undefined));
    expect(await r.relay(PLAIN.id, PLAIN.sessionId!, { ...P, seq: 2 })).toBe('failed');
    expect(r.counts.failed).toBe(2);
  });

  it('a listing that says the room does not exist is no_room; a send not_found is no_room and forgets the agent', async () => {
    const r = make();
    rooms.listParticipants.mockRejectedValueOnce(Object.assign(new Error('nf'), { status: 404 }));
    expect(await r.relay(PLAIN.id, PLAIN.sessionId!, P)).toBe('no_room');
    expect(await r.relay(PLAIN.id, PLAIN.sessionId!, { ...P, seq: 2 })).toBe('relayed');
    rooms.sendData.mockRejectedValueOnce(Object.assign(new Error('nf'), { code: 'not_found' }));
    expect(await r.relay(PLAIN.id, PLAIN.sessionId!, { ...P, seq: 3 })).toBe('no_room');
    const lists = rooms.listParticipants.mock.calls.length;
    await r.relay(PLAIN.id, PLAIN.sessionId!, { ...P, seq: 4 });
    expect(rooms.listParticipants.mock.calls.length).toBe(lists + 1);
  });

  describe('the agent-identity cache', () => {
    it('is a hit within 5 s and is listed again from 5 s', async () => {
      const r = make();
      await r.relay(PLAIN.id, PLAIN.sessionId!, P);
      for (let k = 1; k <= 10; k += 1) {
        clock += k === 10 ? R1_LEXY_PRESENCE_AGENT_TTL_MS - 1 - 9 * 500 : 500;
        await r.relay(PLAIN.id, PLAIN.sessionId!, { ...P, seq: k + 1 });
      }
      expect(rooms.listParticipants).toHaveBeenCalledTimes(1);
      clock += 1;
      await r.relay(PLAIN.id, PLAIN.sessionId!, { ...P, seq: 20 });
      expect(rooms.listParticipants).toHaveBeenCalledTimes(2);
      expect(rooms.sendData).toHaveBeenCalledTimes(12);
      expect(R1_LEXY_PRESENCE_AGENT_TTL_MS).toBe(5_000);
    });

    it('is not shared across bookings or rooms', async () => {
      const r = make();
      for (let seq = 1; seq <= 4; seq += 1) {
        await r.relay(PLAIN.id, PLAIN.sessionId!, { ...P, seq });
        await r.relay(STAFF.id, STAFF.sessionId!, { ...P, seq });
      }
      expect(rooms.listParticipants.mock.calls.map((c) => c[0])).toEqual([ROOM_A, ROOM_B]);
      for (const [room, , , options] of rooms.sendData.mock.calls) {
        expect((options as { destinationIdentities: string[] }).destinationIdentities).toEqual(room === ROOM_A ? ['agent-AJ_A'] : ['agent-AJ_B']);
      }
    });

    it('a new socket epoch lists again', async () => {
      const r = make();
      await r.relay(PLAIN.id, PLAIN.sessionId!, P);
      await r.relay(PLAIN.id, PLAIN.sessionId!, { ...P, epoch: 2 });
      expect(rooms.listParticipants).toHaveBeenCalledTimes(2);
    });

    it('an agent that leaves and rejoins with a new identity is addressed after the cache expires, never the old one again', async () => {
      const r = make();
      await r.relay(PLAIN.id, PLAIN.sessionId!, P);
      byRoom.set(ROOM_A, [{ identity: 'meet-7d000000', kind: 0 }, { identity: 'agent-AJ_new', kind: 4 }]);
      clock += R1_LEXY_PRESENCE_AGENT_TTL_MS;
      for (let seq = 2; seq <= 5; seq += 1) {
        clock += 1_000;
        await r.relay(PLAIN.id, PLAIN.sessionId!, { ...P, seq });
      }
      const targets = rooms.sendData.mock.calls.map((c) => (c[3] as { destinationIdentities: string[] }).destinationIdentities);
      expect(targets[0]).toEqual(['agent-AJ_A']);
      expect(targets.slice(1)).toEqual([['agent-AJ_new'], ['agent-AJ_new'], ['agent-AJ_new'], ['agent-AJ_new']]);
    });

    it('is bounded: past its size the oldest entry is evicted', async () => {
      const r = make();
      const ids = Array.from({ length: R1_LEXY_PRESENCE_CACHE_MAX + 40 }, (_v, i) => `7d000000-0000-4000-8000-${String(i).padStart(12, '0')}`);
      for (const id of ids) {
        byRoom.set(roomNameForSession(id), [{ identity: `agent-${id.slice(-4)}`, kind: 4 }]);
        await r.relay(id, id, P);
      }
      const before = rooms.listParticipants.mock.calls.length;
      await r.relay(ids[0]!, ids[0]!, { ...P, seq: 2 }); // evicted: listed again
      await r.relay(ids.at(-1)!, ids.at(-1)!, { ...P, seq: 2 }); // recent: cached
      expect(rooms.listParticipants.mock.calls.length).toBe(before + 1);
    });
  });
});

// ── phone isolation ─────────────────────────────────────────────────────────────────────────────

describe('phone isolation', () => {
  const SRC = fileURLToPath(new URL('../', import.meta.url));
  const CHANGED = [
    'lib/r1/meet/integrity/switch.ts',
    'lib/r1/meet/integrity/wire.ts',
    'lib/r1/meet/media-ports.ts',
    'routes/r1-integrity.ts',
  ].map((p) => path.join(SRC, p));

  function files(dir: string): string[] {
    return readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) return entry.name === '__tests__' ? [] : files(full);
      return entry.name.endsWith('.ts') && !entry.name.endsWith('.test.ts') ? [full] : [];
    });
  }

  function resolve(from: string, spec: string): string | null {
    if (!spec.startsWith('.')) return null;
    const base = path.resolve(path.dirname(from), spec);
    for (const candidate of [base.replace(/\.js$/, '.ts'), `${base}.ts`, path.join(base, 'index.ts'), base]) {
      if (candidate.endsWith('.ts') && existsSync(candidate) && statSync(candidate).isFile()) return candidate;
    }
    return null;
  }

  function imports(file: string): string[] {
    const source = readFileSync(file, 'utf8');
    const specs = [
      ...source.matchAll(/\bfrom\s+['"]([^'"]+)['"]/g),
      ...source.matchAll(/\bimport\s*\(\s*['"]([^'"]+)['"]\s*\)/g),
      ...source.matchAll(/^\s*import\s+['"]([^'"]+)['"]/gm),
    ].map((m) => m[1]!);
    return specs.map((spec) => resolve(file, spec)).filter((f): f is string => f !== null);
  }

  const lib = path.join(SRC, 'lib');
  const integrations = path.join(SRC, 'integrations');
  const routes = path.join(SRC, 'routes');
  const roots = [
    ...['phone-runtime', 'phone-canary1', 'phone-screening'].flatMap((d) => files(path.join(lib, d))),
    ...readdirSync(lib).filter((n) => /^(candidate-)?phone[a-z0-9-]*\.ts$/.test(n)).map((n) => path.join(lib, n)),
    ...readdirSync(integrations, { withFileTypes: true })
      .filter((e) => e.isDirectory() && /phone/.test(e.name))
      .flatMap((e) => files(path.join(integrations, e.name))),
    ...readdirSync(routes).filter((n) => /phone.*\.ts$/.test(n) && !n.endsWith('.test.ts')).map((n) => path.join(routes, n)),
  ];

  it('finds the phone modules', () => {
    expect(roots.length).toBeGreaterThan(20);
    expect(roots).toContain(path.join(routes, 'phone.ts'));
    expect(roots.some((f) => f.includes(`${path.sep}livekit-phone-dial${path.sep}`))).toBe(true);
  });

  it('no phone module imports, directly or through any chain, a file this slice changed', () => {
    const seen = new Map<string, string>();
    const queue = roots.map((r) => [r, path.relative(SRC, r)] as const);
    for (const [file, via] of queue) seen.set(file, via);
    while (queue.length > 0) {
      const [file, via] = queue.shift()!;
      for (const next of imports(file)) {
        if (seen.has(next)) continue;
        const chain = `${via} -> ${path.relative(SRC, next)}`;
        seen.set(next, chain);
        queue.push([next, chain]);
      }
    }
    const reached = CHANGED.filter((f) => seen.has(f)).map((f) => seen.get(f));
    expect(reached).toEqual([]);
    expect(seen.size).toBeGreaterThan(roots.length);
  });
});

// ── defects found by the independent tests (fixed after 8fffc853) ─────────────────────────────────

describe('DEFECTS', () => {
  const ENDPOINT = { url: 'wss://lk.example.test', apiKey: 'k', apiSecret: 's', target: 'r1' } as LiveKitEndpoint;
  const P: R1LexyPresence = { epoch: 1, seq: 1, face: 'present', faces: 1, video: 'on', why: 'ok', absent_ms: 0 };

  // D3
  it('a new session for the same booking and epoch is listed in its own room, never sent the old room\'s agent', async () => {
    const booking = '7d000000-0000-4000-8000-00000000c001';
    const s1 = '7d000000-0000-4000-8000-0000000000a1';
    const s2 = '7d000000-0000-4000-8000-0000000000a2';
    const byRoom = new Map<string, unknown[]>([
      [roomNameForSession(s1), [{ identity: 'agent-AJ_one', kind: 4 }]],
      [roomNameForSession(s2), [{ identity: 'agent-AJ_two', kind: 4 }]],
    ]);
    const rooms = { listParticipants: vi.fn(async (room: string) => byRoom.get(room) ?? []), sendData: vi.fn(async (..._args: unknown[]) => undefined) };
    const relay = createR1LexyPresenceRelay({ now: () => 1_000, endpoint: () => ENDPOINT, rooms: () => rooms as unknown as R1LexyPresenceRoomClient });
    await relay.relay(booking, s1, P);
    await relay.relay(booking, s2, { ...P, seq: 2 });
    expect(rooms.listParticipants.mock.calls.map((c) => c[0])).toEqual([roomNameForSession(s1), roomNameForSession(s2)]);
    expect(rooms.sendData.mock.calls[1]![3]).toEqual({ topic: 'r1presence', destinationIdentities: ['agent-AJ_two'] });
  });

  // D4
  it('a relay that throws before any send (room client construction) never surfaces as a 5xx', async () => {
    const SECRET = 'q'.repeat(48);
    const fake = createFakeIntegrity();
    const b = liveBooking();
    fake.bookings.set(b.id, b);
    const relay = createR1LexyPresenceRelay({ endpoint: () => ENDPOINT, rooms: () => { throw new Error('bad url'); } });
    const app = express();
    app.use('/v1', express.json(), createR1IntegrityInternalRouter({
      store: fake.store, push: vi.fn(async () => 'ok' as const) as never, participantEvents: async () => [],
      env: { R1_MEET_INTEGRITY: 'on', R1_INTEGRITY_SERVICE_SECRET: SECRET, R1_LEXY_CAMERA_TRUTH: 'on' },
      now: () => Date.parse('2026-12-14T10:45:00.000Z'), log: { info: vi.fn(), warn: vi.fn(), error: vi.fn() } as never,
      workerAuth: (_q, r) => { r.status(403).end(); },
      recordingConfig: () => ({ enabled: false, status: 'disabled' }) as unknown as R1RecordingConfig,
      objectStore: () => { throw new Error('unused'); }, jobs: createFakeJobs(fake).store, pin: async () => undefined,
      presenceRelay: relay,
    }));
    await request(app).post('/v1/bind').set({ Authorization: `Bearer ${SECRET}` }).send({ booking_id: b.id, new_socket: true });
    const res = await request(app).post('/v1/presence').set({ Authorization: `Bearer ${SECRET}` })
      .send({ booking_id: b.id, epoch: 1, seq: 1, face: 'present', faces: 1, video: 'on', why: 'ok', absent_ms: 0 });
    expect(res.status).toBe(200);
    expect(res.body).toEqual({ relayed: false });
  });
});
