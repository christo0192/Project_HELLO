/**
 * Slice 1, "Lexy tells the truth about the camera": the R1_LEXY_CAMERA_TRUTH switch, the bind's
 * `presence` field, `POST /presence` and the relay's agent-identity cache (no database write, no
 * broadcast).
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';
import express from 'express';
import request from 'supertest';
import { DataPacket_Kind } from 'livekit-server-sdk';
import { createR1IntegrityInternalRouter } from '../routes/r1-integrity.js';
import { createFakeIntegrity, liveBooking, type FakeIntegrity } from './support/r1-integrity-fake-store.js';
import { createFakeJobs } from './support/r1-integrity-jobs-fake.js';
import {
  R1_LEXY_PRESENCE_AGENT_TTL_MS,
  createR1LexyPresenceRelay,
  type R1LexyPresence,
  type R1LexyPresenceRelay,
  type R1LexyPresenceRoomClient,
} from '../lib/r1/meet/media-ports.js';
import { r1LexyCameraTruthEffective, r1LexyCameraTruthSwitch } from '../lib/r1/meet/integrity/switch.js';
import { roomNameForSession } from '../lib/room-provisioning.js';
import type { LiveKitEndpoint } from '../lib/livekit-endpoints.js';
import type { R1RecordingConfig } from '../lib/r1/recording/config.js';

const SECRET = 'w'.repeat(40);
const WATCHER = { Authorization: `Bearer ${SECRET}` };
const NOW = Date.parse('2026-12-14T10:45:00.000Z');
const BOOKING = liveBooking();
const STAFF = liveBooking({ id: '7d000000-0000-4000-8000-0000000000aa', staffTrial: true });

let fake: FakeIntegrity;
let env: NodeJS.ProcessEnv;
let log: { info: ReturnType<typeof vi.fn>; warn: ReturnType<typeof vi.fn>; error: ReturnType<typeof vi.fn> };
let relay: { relay: ReturnType<typeof vi.fn>; counts: Record<string, number> };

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
    recordingConfig: () => ({ enabled: false, status: 'disabled' }) as unknown as R1RecordingConfig,
    objectStore: () => { throw new Error('unused'); },
    jobs: createFakeJobs(fake).store,
    pin: async () => undefined,
    presenceRelay: relay as unknown as R1LexyPresenceRelay,
  }));
  return server;
}

function presence(overrides: Record<string, unknown> = {}) {
  return {
    booking_id: BOOKING.id,
    epoch: 1,
    seq: 1,
    face: 'present',
    faces: 1,
    video: 'on',
    why: 'ok',
    absent_ms: 0,
    ...overrides,
  };
}

async function bindNew(bookingId: string) {
  return request(app()).post('/v1/bind').set(WATCHER).send({ booking_id: bookingId, new_socket: true });
}

beforeEach(() => {
  fake = createFakeIntegrity();
  fake.bookings.set(BOOKING.id, BOOKING);
  fake.bookings.set(STAFF.id, STAFF);
  env = { R1_MEET_INTEGRITY: 'on', R1_INTEGRITY_SERVICE_SECRET: SECRET, R1_LEXY_CAMERA_TRUTH: 'on' };
  log = { info: vi.fn(), warn: vi.fn(), error: vi.fn() };
  relay = { relay: vi.fn(async () => 'relayed'), counts: {} };
});

describe('R1_LEXY_CAMERA_TRUTH', () => {
  it('reads off, staff and on (trimmed, any case); anything else is off and flagged invalid', () => {
    expect(r1LexyCameraTruthSwitch({})).toEqual({ setting: 'off', invalid: false });
    expect(r1LexyCameraTruthSwitch({ R1_LEXY_CAMERA_TRUTH: ' ' })).toEqual({ setting: 'off', invalid: false });
    expect(r1LexyCameraTruthSwitch({ R1_LEXY_CAMERA_TRUTH: 'OFF' })).toEqual({ setting: 'off', invalid: false });
    expect(r1LexyCameraTruthSwitch({ R1_LEXY_CAMERA_TRUTH: ' Staff ' })).toEqual({ setting: 'staff', invalid: false });
    expect(r1LexyCameraTruthSwitch({ R1_LEXY_CAMERA_TRUTH: 'on' })).toEqual({ setting: 'on', invalid: false });
    expect(r1LexyCameraTruthSwitch({ R1_LEXY_CAMERA_TRUTH: 'observe' })).toEqual({ setting: 'off', invalid: true });
  });

  it('staff covers staff-trial bookings only', () => {
    expect(r1LexyCameraTruthEffective('off', true)).toBe(false);
    expect(r1LexyCameraTruthEffective('staff', false)).toBe(false);
    expect(r1LexyCameraTruthEffective('staff', true)).toBe(true);
    expect(r1LexyCameraTruthEffective('on', false)).toBe(true);
  });
});

describe('the bind field', () => {
  it('is absent when the switch is off (the bind is otherwise unchanged)', async () => {
    for (const value of [undefined, 'off', 'bogus']) {
      fake = createFakeIntegrity();
      fake.bookings.set(BOOKING.id, BOOKING);
      env = { R1_MEET_INTEGRITY: 'on', R1_INTEGRITY_SERVICE_SECRET: SECRET, ...(value === undefined ? {} : { R1_LEXY_CAMERA_TRUTH: value }) };
      const res = await bindNew(BOOKING.id);
      expect(res.status).toBe(200);
      expect('presence' in res.body).toBe(false);
    }
    expect(log.error).toHaveBeenCalledWith({ error_category: 'r1_lexy_camera_truth_invalid' });
    expect(JSON.stringify(log.error.mock.calls)).not.toContain('bogus');
  });

  it('is true when on, and under staff only for a staff-trial booking', async () => {
    expect((await bindNew(BOOKING.id)).body.presence).toBe(true);
    env = { ...env, R1_LEXY_CAMERA_TRUTH: 'staff' };
    expect('presence' in (await bindNew(BOOKING.id)).body).toBe(false);
    expect((await bindNew(STAFF.id)).body.presence).toBe(true);
  });
});

describe('POST /presence', () => {
  it('answers 404 when the switch is off, reading nothing and relaying nothing', async () => {
    for (const value of [undefined, 'off', 'nope']) {
      env = { R1_MEET_INTEGRITY: 'on', R1_INTEGRITY_SERVICE_SECRET: SECRET, ...(value === undefined ? {} : { R1_LEXY_CAMERA_TRUTH: value }) };
      const res = await request(app()).post('/v1/presence').set(WATCHER).send(presence());
      expect(res.status).toBe(404);
      expect(res.body).toEqual({ error: 'not_found' });
    }
    expect(fake.calls).toEqual([]);
    expect(relay.relay).not.toHaveBeenCalled();
  });

  it('answers 404 when the integrity master switch is off', async () => {
    env = { R1_INTEGRITY_SERVICE_SECRET: SECRET, R1_LEXY_CAMERA_TRUTH: 'on' };
    expect((await request(app()).post('/v1/presence').set(WATCHER).send(presence())).status).toBe(404);
    expect(relay.relay).not.toHaveBeenCalled();
  });

  it('needs the watcher bearer', async () => {
    expect((await request(app()).post('/v1/presence').send(presence())).status).toBe(401);
    expect(relay.relay).not.toHaveBeenCalled();
  });

  it('under staff answers 404 for an ordinary booking and relays for a staff-trial booking', async () => {
    env = { ...env, R1_LEXY_CAMERA_TRUTH: 'staff' };
    await bindNew(STAFF.id);
    expect((await request(app()).post('/v1/presence').set(WATCHER).send(presence())).status).toBe(404);
    const res = await request(app()).post('/v1/presence').set(WATCHER).send(presence({ booking_id: STAFF.id }));
    expect(res.status).toBe(200);
    expect(res.body).toEqual({ relayed: true });
    expect(relay.relay).toHaveBeenCalledTimes(1);
    expect(relay.relay.mock.calls[0]![0]).toBe(STAFF.id);
    expect(relay.relay.mock.calls[0]![1]).toBe(STAFF.sessionId);
  });

  it('fences the epoch: an old or unbound epoch is 409 stale_epoch and nothing is relayed', async () => {
    expect((await request(app()).post('/v1/presence').set(WATCHER).send(presence())).body).toEqual({ error: 'stale_epoch' });
    await bindNew(BOOKING.id);
    await bindNew(BOOKING.id); // epoch 2
    const stale = await request(app()).post('/v1/presence').set(WATCHER).send(presence({ epoch: 1 }));
    expect(stale.status).toBe(409);
    expect(stale.body).toEqual({ error: 'stale_epoch' });
    expect(relay.relay).not.toHaveBeenCalled();
    const ok = await request(app()).post('/v1/presence').set(WATCHER).send(presence({ epoch: 2 }));
    expect(ok.status).toBe(200);
  });

  it('answers 404 for a booking not live, and 409 no_session (not yet) for one whose attempt has no session', async () => {
    const noSession = liveBooking({ id: '7d000000-0000-4000-8000-0000000000b1', sessionId: null });
    const ended = liveBooking({ id: '7d000000-0000-4000-8000-0000000000b2', status: 'completed' });
    fake.bookings.set(noSession.id, noSession);
    fake.bookings.set(ended.id, ended);
    const gone = await request(app()).post('/v1/presence').set(WATCHER).send(presence({ booking_id: ended.id }));
    expect(gone.status).toBe(404);
    await bindNew(noSession.id);
    const held = await request(app()).post('/v1/presence').set(WATCHER).send(presence({ booking_id: noSession.id }));
    expect(held.status).toBe(409);
    expect(held.body).toEqual({ error: 'no_session' });
    expect(relay.relay).not.toHaveBeenCalled();
  });

  it('validates the payload strictly and names the field', async () => {
    await bindNew(BOOKING.id);
    const cases: Array<[Record<string, unknown>, string]> = [
      [{ extra: 1 }, 'extra'],
      [{ face: 'maybe' }, 'face'],
      [{ video: 'off' }, 'video'],
      [{ why: 'camera' }, 'why'],
      [{ seq: 0 }, 'seq'],
      [{ seq: 1.5 }, 'seq'],
      [{ faces: 33 }, 'faces'],
      [{ absent_ms: -1 }, 'absent_ms'],
      [{ absent_ms: 86_400_001 }, 'absent_ms'],
      [{ epoch: 0 }, 'epoch'],
      [{ booking_id: 'not-a-uuid' }, 'booking_id'],
    ];
    for (const [over, field] of cases) {
      const res = await request(app()).post('/v1/presence').set(WATCHER).send(presence(over));
      expect(res.status, field).toBe(400);
      expect(res.body).toEqual({ error: 'invalid_request', field });
    }
    expect(relay.relay).not.toHaveBeenCalled();
  });

  it('stores nothing: the only store reads are the booking and the lease', async () => {
    await bindNew(BOOKING.id);
    fake.calls.length = 0;
    const res = await request(app()).post('/v1/presence').set(WATCHER).send(presence({ face: 'absent', faces: 0, absent_ms: 4200 }));
    expect(res.status).toBe(200);
    expect(fake.calls.sort()).toEqual(['binding', 'booking']);
    expect(relay.relay.mock.calls[0]![2]).toMatchObject({ epoch: 1, seq: 1, face: 'absent', faces: 0, absent_ms: 4200 });
    expect(log.info).toHaveBeenCalledWith({ error_category: 'r1_lexy_presence_relayed', error_type: 'absent' });
  });

  it('answers 200 relayed:false and logs a closed drop when no agent is known', async () => {
    relay.relay.mockResolvedValue('no_agent');
    await bindNew(BOOKING.id);
    const res = await request(app()).post('/v1/presence').set(WATCHER).send(presence());
    expect(res.status).toBe(200);
    expect(res.body).toEqual({ relayed: false });
    expect(log.warn).toHaveBeenCalledWith({ error_category: 'r1_lexy_presence_dropped', error_type: 'no_agent' });
  });
});

describe('the relay', () => {
  const ENDPOINT: LiveKitEndpoint = { url: 'wss://lk.example.test', apiKey: 'k', apiSecret: 's', target: 'r1' } as LiveKitEndpoint;
  const SESSION = BOOKING.sessionId!;
  const P: R1LexyPresence = { epoch: 1, seq: 1, face: 'present', faces: 1, video: 'on', why: 'ok', absent_ms: 0 };
  let clock: number;
  let participants: unknown[];
  let rooms: { listParticipants: ReturnType<typeof vi.fn>; sendData: ReturnType<typeof vi.fn> };

  function make() {
    return createR1LexyPresenceRelay({
      now: () => clock,
      endpoint: () => ENDPOINT,
      rooms: () => rooms as unknown as R1LexyPresenceRoomClient,
    });
  }

  beforeEach(() => {
    clock = 1_000;
    participants = [
      { identity: 'meet-7d000000', kind: 0 },
      { identity: 'agent-AJ_1', kind: 4 },
      { identity: 'agent-json', kind: 'AGENT' },
    ];
    rooms = {
      listParticipants: vi.fn(async () => participants),
      sendData: vi.fn(async () => undefined),
    };
  });

  it('sends one reliable packet on topic r1presence to the agent identities of the session room only', async () => {
    const r = make();
    expect(await r.relay(BOOKING.id, SESSION, P)).toBe('relayed');
    expect(rooms.listParticipants).toHaveBeenCalledWith(roomNameForSession(SESSION));
    const [room, data, kind, options] = rooms.sendData.mock.calls[0]!;
    expect(room).toBe(roomNameForSession(SESSION));
    expect(kind).toBe(DataPacket_Kind.RELIABLE);
    expect(options).toEqual({ topic: 'r1presence', destinationIdentities: ['agent-AJ_1', 'agent-json'] });
    expect(JSON.parse(new TextDecoder().decode(data as Uint8Array))).toEqual({
      v: 1, kind: 'presence', epoch: 1, seq: 1, face: 'present', faces: 1, video: 'on', why: 'ok', absent_ms: 0,
    });
  });

  it('caches the agent per booking, epoch and room for 5 s, then lists again; a new epoch lists again', async () => {
    const r = make();
    await r.relay(BOOKING.id, SESSION, P);
    clock += R1_LEXY_PRESENCE_AGENT_TTL_MS - 1;
    await r.relay(BOOKING.id, SESSION, { ...P, seq: 2 });
    expect(rooms.listParticipants).toHaveBeenCalledTimes(1);
    clock += 1;
    await r.relay(BOOKING.id, SESSION, { ...P, seq: 3 });
    expect(rooms.listParticipants).toHaveBeenCalledTimes(2);
    await r.relay(BOOKING.id, SESSION, { ...P, epoch: 2 });
    expect(rooms.listParticipants).toHaveBeenCalledTimes(3);
    expect(rooms.sendData).toHaveBeenCalledTimes(4);
  });

  it('never broadcasts: no agent in the room drops and counts, and the next post lists again', async () => {
    participants = [{ identity: 'meet-7d000000', kind: 0 }];
    const r = make();
    expect(await r.relay(BOOKING.id, SESSION, P)).toBe('no_agent');
    expect(await r.relay(BOOKING.id, SESSION, { ...P, seq: 2 })).toBe('no_agent');
    expect(rooms.sendData).not.toHaveBeenCalled();
    expect(rooms.listParticipants).toHaveBeenCalledTimes(2);
    expect(r.counts.no_agent).toBe(2);
  });

  it('a failed send forgets the cached agent; a missing room is no_room; no endpoint is unconfigured', async () => {
    const r = make();
    await r.relay(BOOKING.id, SESSION, P);
    rooms.sendData.mockRejectedValueOnce(Object.assign(new Error('x'), { code: 'not_found' }));
    expect(await r.relay(BOOKING.id, SESSION, { ...P, seq: 2 })).toBe('no_room');
    await r.relay(BOOKING.id, SESSION, { ...P, seq: 3 });
    expect(rooms.listParticipants).toHaveBeenCalledTimes(2);
    rooms.listParticipants.mockRejectedValueOnce(new Error('boom'));
    clock += R1_LEXY_PRESENCE_AGENT_TTL_MS;
    expect(await r.relay(BOOKING.id, SESSION, { ...P, seq: 4 })).toBe('failed');
    const none = createR1LexyPresenceRelay({
      endpoint: () => ({ ...ENDPOINT, apiSecret: '' }),
      rooms: () => rooms as unknown as R1LexyPresenceRoomClient,
    });
    expect(await none.relay(BOOKING.id, SESSION, P)).toBe('unconfigured');
  });
});
