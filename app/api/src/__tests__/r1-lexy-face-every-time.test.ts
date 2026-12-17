/**
 * Lexy vision PR 3 (smoke tests; the independent tester writes the full set): the
 * R1_LEXY_FACE_EVERY_TIME switch and face mode, the code-only presence rule block, the bind's
 * `face_every_time` field, the presence packet's extra fields and the presence still routes.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';
import express from 'express';
import request from 'supertest';
import { createR1IntegrityInternalRouter } from '../routes/r1-integrity.js';
import { createFakeIntegrity, liveBooking, type FakeIntegrity } from './support/r1-integrity-fake-store.js';
import { createFakeJobs } from './support/r1-integrity-jobs-fake.js';
import { r1LexyPresencePacket, type R1LexyPresenceRelay } from '../lib/r1/meet/media-ports.js';
import { r1LexyFaceEveryTimeSwitch, r1LexyFaceMode } from '../lib/r1/meet/integrity/switch.js';
import {
  R1_INTEGRITY_DEFAULT_RULES,
  R1_LEXY_PRESENCE_RULE,
  parseR1IntegrityRule,
  parseR1LexyPresenceRule,
} from '../lib/r1/meet/integrity/rules.js';
import type { R1RecordingConfig } from '../lib/r1/recording/config.js';
import type { R1ObjectStore } from '../lib/r1/recording/store.js';

const SECRET = 'w'.repeat(40);
const WATCHER = { Authorization: `Bearer ${SECRET}` };
const NOW = Date.parse('2026-12-14T10:45:00.000Z');
const BOOKING = liveBooking();
const STAFF = liveBooking({ id: '7d000000-0000-4000-8000-0000000000aa', staffTrial: true, sessionId: '7d000000-0000-4000-8000-0000000000a3' });
const STAFF_PREFIX = `r1/${STAFF.roundId}/${STAFF.sessionId}/`;

let fake: FakeIntegrity;
let env: NodeJS.ProcessEnv;
let log: { info: ReturnType<typeof vi.fn>; warn: ReturnType<typeof vi.fn>; error: ReturnType<typeof vi.fn> };
let relay: { relay: ReturnType<typeof vi.fn>; counts: Record<string, number> };
let objects: Record<string, { bytes: number; body: Uint8Array }>;

const objectStore = (): R1ObjectStore => ({
  presignPut: vi.fn(async (key: string) => `https://r2.example.test/${key}?sig=secret`),
  head: vi.fn(async (key: string) => (objects[key] ? { bytes: objects[key]!.bytes, etag: 'e' } : null)),
  read: vi.fn(async (key: string) => (async function* () { yield objects[key]!.body; })()),
  remove: vi.fn(async (keys: string[]) => { for (const key of keys) delete objects[key]; }),
} as unknown as R1ObjectStore);

function app() {
  const server = express();
  server.use('/v1', express.json({ limit: '64kb' }), createR1IntegrityInternalRouter({
    store: fake.store,
    push: vi.fn(async () => 'ok' as const) as never,
    participantEvents: async () => [],
    env,
    now: () => NOW,
    log: log as never,
    workerAuth: (_req, res) => { res.status(403).end(); },
    recordingConfig: () => ({ enabled: true, status: 'enabled', s3: { bucket: 'ik-r1-recordings' } }) as unknown as R1RecordingConfig,
    objectStore,
    jobs: createFakeJobs(fake).store,
    pin: async () => undefined,
    presenceRelay: relay as unknown as R1LexyPresenceRelay,
  }));
  return server;
}

const presence = (overrides: Record<string, unknown> = {}) => ({
  booking_id: BOOKING.id, epoch: 1, seq: 1, face: 'absent', faces: 0, video: 'on', why: 'ok', absent_ms: 2100, ...overrides,
});
const bind = (bookingId: string) => request(app()).post('/v1/bind').set(WATCHER).send({ booking_id: bookingId, new_socket: true });

beforeEach(() => {
  fake = createFakeIntegrity();
  fake.bookings.set(BOOKING.id, BOOKING);
  fake.bookings.set(STAFF.id, STAFF);
  fake.recordings.set(STAFF.sessionId!, { status: 'ready', deleteRequested: false, bucket: 'ik-r1-recordings', prefix: STAFF_PREFIX } as never);
  env = { R1_MEET_INTEGRITY: 'on', R1_INTEGRITY_SERVICE_SECRET: SECRET, R1_LEXY_CAMERA_TRUTH: 'on', R1_LEXY_FACE_EVERY_TIME: 'on' };
  log = { info: vi.fn(), warn: vi.fn(), error: vi.fn() };
  relay = { relay: vi.fn(async () => 'relayed'), counts: {} };
  objects = {};
});

describe('R1_LEXY_FACE_EVERY_TIME and the face mode', () => {
  it('reads off, log, staff and on; anything else is off and invalid', () => {
    expect(r1LexyFaceEveryTimeSwitch({})).toEqual({ setting: 'off', invalid: false });
    expect(r1LexyFaceEveryTimeSwitch({ R1_LEXY_FACE_EVERY_TIME: ' LOG ' })).toEqual({ setting: 'log', invalid: false });
    expect(r1LexyFaceEveryTimeSwitch({ R1_LEXY_FACE_EVERY_TIME: 'staff' })).toEqual({ setting: 'staff', invalid: false });
    expect(r1LexyFaceEveryTimeSwitch({ R1_LEXY_FACE_EVERY_TIME: 'on' })).toEqual({ setting: 'on', invalid: false });
    expect(r1LexyFaceEveryTimeSwitch({ R1_LEXY_FACE_EVERY_TIME: 'say' })).toEqual({ setting: 'off', invalid: true });
  });

  it('the mode: on is everyone (never forced down to staff), staff is trials only, nothing without the camera truth', () => {
    expect(r1LexyFaceMode('on', false, true)).toBe('say');
    expect(r1LexyFaceMode('staff', true, true)).toBe('say');
    expect(r1LexyFaceMode('staff', false, true)).toBe('off');
    expect(r1LexyFaceMode('log', false, true)).toBe('log');
    expect(r1LexyFaceMode('on', true, false)).toBe('off');
    expect(r1LexyFaceMode('off', true, true)).toBe('off');
  });
});

describe('the presence rule block', () => {
  it('the code default is within its bounds; values outside fail; face_absent is untouched', () => {
    expect(parseR1LexyPresenceRule(R1_LEXY_PRESENCE_RULE)).toEqual(R1_LEXY_PRESENCE_RULE);
    expect(parseR1LexyPresenceRule({ ...R1_LEXY_PRESENCE_RULE, absent_s: 1.45 })).toBeNull();
    expect(parseR1LexyPresenceRule({ ...R1_LEXY_PRESENCE_RULE, interval_ms: 99 })).toBeNull();
    expect(parseR1LexyPresenceRule({ ...R1_LEXY_PRESENCE_RULE, end_hits: 7 })).toBeNull();
    expect(R1_INTEGRITY_DEFAULT_RULES.face_absent.thresholds).toEqual({ absent_s: 5, min_frame_coverage: 0.7, absent_ratio: 0.9 });
    const faceAbsent = { ...R1_INTEGRITY_DEFAULT_RULES.face_absent, thresholds: { ...R1_INTEGRITY_DEFAULT_RULES.face_absent.thresholds, absent_s: 1.4 } };
    expect(parseR1IntegrityRule('face_absent', faceAbsent)).toBeNull();
  });
});

describe('bind', () => {
  it('carries face_every_time only while the mode is not off', async () => {
    const on = await bind(BOOKING.id);
    expect(on.body.face_every_time).toEqual({ mode: 'say', presence_ms: 200, presence_rule: { ...R1_LEXY_PRESENCE_RULE } });
    env.R1_LEXY_FACE_EVERY_TIME = 'off';
    const off = await bind(BOOKING.id);
    expect(off.body).not.toHaveProperty('face_every_time');
    expect(off.body.presence).toBe(true);
  });

  it('review L1: an invalid face setting raises its closed alert even while the camera truth is not in effect (and is off)', async () => {
    for (const camera of ['off', 'staff']) {
      env.R1_LEXY_CAMERA_TRUTH = camera;
      env.R1_LEXY_FACE_EVERY_TIME = 'garbage';
      log.error.mockClear();
      const answer = await bind(BOOKING.id);
      expect(answer.status).toBe(200);
      expect(answer.body).not.toHaveProperty('face_every_time');
      expect(log.error).toHaveBeenCalledWith({ error_category: 'r1_lexy_face_every_time_invalid' });
      expect(JSON.stringify(log.error.mock.calls)).not.toContain('garbage');
    }
    // A valid value raises nothing, camera truth or not.
    env.R1_LEXY_FACE_EVERY_TIME = 'log';
    log.error.mockClear();
    await bind(BOOKING.id);
    expect(log.error).not.toHaveBeenCalled();
  });
});

describe('presence packet fields', () => {
  it('mode on: face_mode, episode and machine are relayed; a bad episode is 400', async () => {
    await bind(BOOKING.id);
    const ok = await request(app()).post('/v1/presence').set(WATCHER).send(presence({ episode: '1-3', machine: 'abc123' }));
    expect(ok.status).toBe(200);
    expect(relay.relay.mock.calls[0]![2]).toMatchObject({ face_every_time: { face_mode: 'say', episode: '1-3', machine: 'abc123' } });
    const bad = await request(app()).post('/v1/presence').set(WATCHER).send(presence({ seq: 2, episode: 'x' }));
    expect(bad.body).toEqual({ error: 'invalid_request', field: 'episode' });
  });

  it('review L3: the episode must be of the body\'s epoch (400 episode), checked after the fence', async () => {
    await bind(BOOKING.id);
    await bind(BOOKING.id); // epoch 2
    const other = await request(app()).post('/v1/presence').set(WATCHER).send(presence({ epoch: 2, episode: '1-5' }));
    expect(other.body).toEqual({ error: 'invalid_request', field: 'episode' });
    expect(relay.relay).not.toHaveBeenCalled();
    // The stale epoch is still 409 first, whatever the episode.
    expect((await request(app()).post('/v1/presence').set(WATCHER).send(presence({ epoch: 1, episode: '2-5' }))).body)
      .toEqual({ error: 'stale_epoch' });
    const own = await request(app()).post('/v1/presence').set(WATCHER).send(presence({ epoch: 2, seq: 2, episode: '2-5' }));
    expect(own.status).toBe(200);
    expect(relay.relay.mock.calls[0]![2]).toMatchObject({ face_every_time: { episode: '2-5' } });
    // No episode at all is fine.
    expect((await request(app()).post('/v1/presence').set(WATCHER).send(presence({ epoch: 2, seq: 3 }))).status).toBe(200);
  });

  it('mode off: any episode or machine is accepted and dropped; the packet is slice 1\'s', async () => {
    env.R1_LEXY_FACE_EVERY_TIME = 'off';
    await bind(BOOKING.id);
    const answer = await request(app()).post('/v1/presence').set(WATCHER).send(presence({ episode: 'not valid', machine: 42 }));
    expect(answer.status).toBe(200);
    const sent = relay.relay.mock.calls[0]![2];
    expect(sent).not.toHaveProperty('face_every_time');
    expect(Object.keys(JSON.parse(new TextDecoder().decode(r1LexyPresencePacket(sent)))).sort())
      .toEqual(['absent_ms', 'epoch', 'face', 'faces', 'kind', 'seq', 'v', 'video', 'why']);
  });
});

describe('presence stills', () => {
  const url = (overrides: Record<string, unknown> = {}) => ({ booking_id: STAFF.id, epoch: 1, episode: '1-1', bytes: 1000, sha256: 'a'.repeat(64), ...overrides });

  it('a staff trial (capture): presigned under the prefix, verified on done; no URL logged', async () => {
    await bind(STAFF.id);
    const answer = await request(app()).post('/v1/presence/still-url').set(WATCHER).send(url());
    expect(answer.status).toBe(200);
    expect(answer.body.put_url).toContain(`${STAFF_PREFIX}integrity/presence-1-1.jpg`);
    objects[`${STAFF_PREFIX}integrity/presence-1-1.jpg`] = { bytes: 4, body: new Uint8Array([0xff, 0xd8, 0xff, 0xe0]) };
    const done = await request(app()).post('/v1/presence/still-done').set(WATCHER).send({ booking_id: STAFF.id, epoch: 1, episode: '1-1' });
    expect(done.body).toEqual({ ok: true });
    expect(JSON.stringify([log.info.mock.calls, log.warn.mock.calls, log.error.mock.calls])).not.toContain('r2.example.test');
  });

  it('no capture (not a staff trial) is 404; a stale epoch is 409; a bad JPEG is removed; switch off is 404', async () => {
    await bind(BOOKING.id);
    expect((await request(app()).post('/v1/presence/still-url').set(WATCHER).send(url({ booking_id: BOOKING.id }))).status).toBe(404);
    await bind(STAFF.id);
    expect((await request(app()).post('/v1/presence/still-url').set(WATCHER).send(url({ epoch: 9 }))).body).toEqual({ error: 'stale_epoch' });
    const key = `${STAFF_PREFIX}integrity/presence-1-2.jpg`;
    objects[key] = { bytes: 4, body: new Uint8Array([1, 2, 3, 4]) };
    const bad = await request(app()).post('/v1/presence/still-done').set(WATCHER).send({ booking_id: STAFF.id, epoch: 1, episode: '1-2' });
    expect(bad.body).toEqual({ error: 'invalid_request', field: 'episode' });
    expect(objects[key]).toBeUndefined();
    env.R1_LEXY_FACE_EVERY_TIME = 'off';
    expect((await request(app()).post('/v1/presence/still-url').send(url())).status).toBe(404);
  });

  it('review L3: still-url and still-done refuse an episode of another epoch (400 episode, nothing presigned or removed)', async () => {
    await bind(STAFF.id);
    await bind(STAFF.id); // epoch 2
    const server = app();
    const key = `${STAFF_PREFIX}integrity/presence-1-5.jpg`;
    objects[key] = { bytes: 4, body: new Uint8Array([0xff, 0xd8, 0xff, 0xe0]) };
    const presign = await request(server).post('/v1/presence/still-url').set(WATCHER).send(url({ epoch: 2, episode: '1-5' }));
    expect(presign.body).toEqual({ error: 'invalid_request', field: 'episode' });
    const done = await request(server).post('/v1/presence/still-done').set(WATCHER).send({ booking_id: STAFF.id, epoch: 2, episode: '1-5' });
    expect(done.body).toEqual({ error: 'invalid_request', field: 'episode' });
    expect(objects[key]).toBeDefined();
    expect((await request(server).post('/v1/presence/still-url').set(WATCHER).send(url({ epoch: 2, episode: '2-5' }))).status).toBe(200);
    // Leading zeros name the same number.
    expect((await request(server).post('/v1/presence/still-url').set(WATCHER).send(url({ epoch: 2, episode: '02-6' }))).status).toBe(200);
  });

  it('a staff trial whose attempt has no session yet: 409 no_session after the fence (never a 404)', async () => {
    const early = liveBooking({ id: '7d000000-0000-4000-8000-0000000000bb', staffTrial: true, sessionId: null });
    fake.bookings.set(early.id, early);
    await bind(early.id);
    expect((await request(app()).post('/v1/presence/still-url').set(WATCHER).send(url({ booking_id: early.id, epoch: 9 }))).body)
      .toEqual({ error: 'stale_epoch' });
    expect((await request(app()).post('/v1/presence/still-url').set(WATCHER).send(url({ booking_id: early.id }))).body)
      .toEqual({ error: 'no_session' });
    expect((await request(app()).post('/v1/presence/still-done').set(WATCHER).send({ booking_id: early.id, epoch: 1, episode: '1-1' })).body)
      .toEqual({ error: 'no_session' });
  });

  it('the cap: 200 distinct episodes per booking and epoch, a known episode may ask again', async () => {
    await bind(STAFF.id);
    const server = app();
    for (let i = 1; i <= 200; i += 1) {
      expect((await request(server).post('/v1/presence/still-url').set(WATCHER).send(url({ episode: `1-${i}` }))).status).toBe(200);
    }
    expect((await request(server).post('/v1/presence/still-url').set(WATCHER).send(url({ episode: '1-201' }))).body).toEqual({ error: 'cap_reached' });
    expect((await request(server).post('/v1/presence/still-url').set(WATCHER).send(url({ episode: '1-7' }))).status).toBe(200);
  }, 60_000);
});
