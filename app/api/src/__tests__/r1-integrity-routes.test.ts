/**
 * M044 S02: the integrity watcher's internal routes and the voice worker's intervention report
 * (routes/r1-integrity.ts), against an in-memory store (support/r1-integrity-fake-store.ts) whose
 * database rules are proven on real Postgres by app/supabase/tests/r1_integrity_assert.sql.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';
import express, { type NextFunction, type Request, type Response } from 'express';
import request from 'supertest';
import { createR1IntegrityInternalRouter } from '../routes/r1-integrity.js';
import { createFakeIntegrity, liveBooking, type FakeIntegrity } from './support/r1-integrity-fake-store.js';
import { createFakeJobs } from './support/r1-integrity-jobs-fake.js';
import { R1StoreError, type R1ObjectStore } from '../lib/r1/recording/store.js';
import type { R1RecordingConfig } from '../lib/r1/recording/config.js';
import { R1_INTEGRITY_ENDED_BY } from '../lib/r1/meet/integrity/wire.js';

const SECRET = 'w'.repeat(40);
const WATCHER = { Authorization: `Bearer ${SECRET}` };
const WORKER = { Authorization: 'Bearer worker-credential' };
const NOW = Date.parse('2026-12-14T10:45:00.000Z');
const BOOKING = liveBooking();
const DETECTION = '7d000000-0000-4000-8000-0000000000d1';

let fake: FakeIntegrity;
let push: ReturnType<typeof vi.fn>;
let env: NodeJS.ProcessEnv;
let log: { info: ReturnType<typeof vi.fn>; warn: ReturnType<typeof vi.fn>; error: ReturnType<typeof vi.fn> };
let objects: Record<string, { bytes: number; body: Uint8Array }>;
let recordingEnabled: boolean;

const objectStore = (): R1ObjectStore => ({
  presignPut: vi.fn(async (key: string) => `https://r2.example.test/${key}?sig=secret`),
  head: vi.fn(async (key: string) => (objects[key] ? { bytes: objects[key]!.bytes, etag: 'e' } : null)),
  read: vi.fn(async (key: string) => {
    const object = objects[key];
    if (!object) throw new R1StoreError('not_found');
    return (async function* () { yield object.body; })();
  }),
  remove: vi.fn(async (keys: string[]) => { for (const key of keys) delete objects[key]; }),
} as unknown as R1ObjectStore);

function app() {
  const workerAuth = (req: Request, res: Response, next: NextFunction): void => {
    if (req.header('authorization') !== WORKER.Authorization) {
      res.status(403).json({ error: 'access_denied' });
      return;
    }
    next();
  };
  const server = express();
  server.use('/v1', express.json({ limit: '64kb' }), createR1IntegrityInternalRouter({
    store: fake.store,
    push: push as never,
    participantEvents: async () => [
      { type: 'join', participantId: 100, isBot: true, occurredAt: '2026-12-14T10:28:00.000Z' },
      { type: 'join', participantId: 101, isBot: null, occurredAt: '2026-12-14T10:30:00.000Z' },
    ],
    env: env,
    now: () => NOW,
    log: log as never,
    workerAuth,
    recordingConfig: () => (recordingEnabled
      ? { enabled: true, status: 'enabled', s3: { bucket: 'ik-r1-recordings' } } as unknown as R1RecordingConfig
      : { enabled: false, status: 'disabled' } as unknown as R1RecordingConfig),
    objectStore,
    // M044 A4: the job registry (no job registered here) and a pin port that is never reached.
    jobs: createFakeJobs(fake).store,
    pin: async () => undefined,
  }));
  return server;
}

function flagBody(overrides: Record<string, unknown> = {}) {
  return {
    booking_id: BOOKING.id,
    epoch: 1,
    origin: 'live',
    detection_id: DETECTION,
    rule_id: 'face_absent',
    rule_version: 'r1-integrity-v1',
    engine: 'pb',
    participant_role: 'candidate',
    participant_id: 101,
    started_at: '2026-12-14T10:44:55.000Z',
    ended_at: null,
    measured: { absent_ratio: 0.95, frames: 40 },
    thresholds: { absent_s: 5 },
    vlm_verdict: null,
    ...overrides,
  };
}

async function bound(): Promise<void> {
  const res = await request(app()).post('/v1/bind').set(WATCHER).send({ booking_id: BOOKING.id, new_socket: true });
  expect(res.status).toBe(200);
}

beforeEach(() => {
  fake = createFakeIntegrity();
  fake.bookings.set(BOOKING.id, BOOKING);
  fake.recordings.set(BOOKING.sessionId!, {
    status: 'ready', deleteRequested: false, bucket: 'ik-r1-recordings', prefix: `r1/${BOOKING.roundId}/${BOOKING.sessionId}/`,
  });
  push = vi.fn(async () => 'ok' as const);
  env = { R1_MEET_INTEGRITY: 'on', R1_INTEGRITY_SERVICE_SECRET: SECRET };
  log = { info: vi.fn(), warn: vi.fn(), error: vi.fn() };
  objects = {};
  recordingEnabled = true;
});

describe('the switch off', () => {
  const routes: ReadonlyArray<readonly ['get' | 'post', string]> = [
    ['post', '/v1/bind'], ['post', '/v1/candidate-map'], ['post', '/v1/flags'], ['post', '/v1/flags/end'],
    ['post', '/v1/flags/after-check'], ['post', '/v1/flags/still-url'], ['post', '/v1/flags/still-done'],
    ['post', '/v1/health'], ['get', '/v1/live'], ['post', '/v1/intervention'],
  ];
  for (const value of [undefined, '', 'off', 'OFF ', 'maybe']) {
    it(`answers 404 on every route, reading nothing (R1_MEET_INTEGRITY=${String(value)})`, async () => {
      env = { R1_INTEGRITY_SERVICE_SECRET: SECRET, ...(value === undefined ? {} : { R1_MEET_INTEGRITY: value }) };
      for (const [method, path] of routes) {
        const res = await request(app())[method](path).set(WATCHER).set(WORKER).send({});
        expect(res.status, path).toBe(404);
        expect(res.body).toEqual({ error: 'not_found' });
        expect(res.headers['cache-control']).toBe('no-store');
      }
      expect(fake.calls).toEqual([]);
      expect(push).not.toHaveBeenCalled();
      // A malformed value is off, with one closed alert per request and never the value.
      if (value === 'maybe') {
        expect(log.error).toHaveBeenCalledWith({ error_category: 'r1_meet_integrity_switch_invalid' });
        expect(JSON.stringify(log.error.mock.calls)).not.toContain('maybe');
      }
    });
  }
});

describe('the watcher bearer', () => {
  it('fails closed (503) when the secret is unset or shorter than 32 characters', async () => {
    for (const secret of [undefined, 'short']) {
      env = { R1_MEET_INTEGRITY: 'on', ...(secret === undefined ? {} : { R1_INTEGRITY_SERVICE_SECRET: secret }) };
      const res = await request(app()).post('/v1/bind').set(WATCHER).send({ booking_id: BOOKING.id, new_socket: true });
      expect(res.status).toBe(503);
      expect(res.body).toEqual({ error: 'integrity_auth_not_configured' });
    }
    expect(fake.calls).toEqual([]);
  });

  it('answers 401 with no body for a missing or wrong bearer', async () => {
    for (const header of [{}, { Authorization: 'Bearer nope' }, { Authorization: `Bearer ${SECRET}x` }, { Authorization: SECRET }]) {
      const res = await request(app()).get('/v1/live').set(header);
      expect(res.status).toBe(401);
      expect(res.text).toBe('');
    }
    expect(fake.calls).toEqual([]);
  });

  it('is not the worker credential, and the worker route does not take the watcher bearer', async () => {
    expect((await request(app()).get('/v1/live').set(WORKER)).status).toBe(401);
    expect((await request(app()).post('/v1/intervention').set(WATCHER).send({})).status).toBe(403);
  });
});

describe('POST /bind', () => {
  it('issues epoch 1 then 2 for new sockets, keeps it on a re-bind and refuses an old epoch', async () => {
    const first = await request(app()).post('/v1/bind').set(WATCHER).send({ booking_id: BOOKING.id, new_socket: true });
    expect(first.status).toBe(200);
    expect(first.body).toMatchObject({
      booking_id: BOOKING.id,
      epoch: 1,
      recall_bot_id: BOOKING.recallBotId,
      bot_participant_id: 100,
      session_id: BOOKING.sessionId,
      round_id: BOOKING.roundId,
      mode: 'on',
      video: true,
      capture: false,
      postcall: true,
      ruleset_version: 'r1-integrity-v1',
      candidate_map: [],
      interventions: [],
    });
    expect(Object.keys(first.body.rules).sort()).toHaveLength(12);
    expect(first.body.rules.face_absent).toEqual({
      enabled: true, engine: 'pb', action: 'record_and_speak', speak_after_s: 0, max_per_interview: 2,
      cooldown_s: 180, visible_to_reviewers: true, thresholds: { absent_s: 5, min_frame_coverage: 0.7, absent_ratio: 0.9 },
    });
    const second = await request(app()).post('/v1/bind').set(WATCHER).send({ booking_id: BOOKING.id, new_socket: true });
    expect(second.body.epoch).toBe(2);
    expect((await request(app()).post('/v1/bind').set(WATCHER).send({ booking_id: BOOKING.id, epoch: 2 })).body.epoch).toBe(2);
    const stale = await request(app()).post('/v1/bind').set(WATCHER).send({ booking_id: BOOKING.id, epoch: 1 });
    expect(stale.status).toBe(409);
    expect(stale.body).toEqual({ error: 'stale_epoch' });
  });

  it('R1: exactly one of new_socket:true or epoch; unknown fields refused by name', async () => {
    for (const body of [{ booking_id: BOOKING.id }, { booking_id: BOOKING.id, new_socket: true, epoch: 1 }, { booking_id: BOOKING.id, new_socket: false }]) {
      const res = await request(app()).post('/v1/bind').set(WATCHER).send(body);
      expect(res.status).toBe(400);
      expect(res.body).toEqual({ error: 'invalid_request', field: 'new_socket' });
    }
    const unknown = await request(app()).post('/v1/bind').set(WATCHER).send({ booking_id: BOOKING.id, new_socket: true, extra: 1 });
    expect(unknown.body).toEqual({ error: 'invalid_request', field: 'extra' });
    const upper = await request(app()).post('/v1/bind').set(WATCHER).send({ booking_id: BOOKING.id.toUpperCase(), new_socket: true });
    expect(upper.body).toEqual({ error: 'invalid_request', field: 'booking_id' });
  });

  it('404 for an unknown booking, one without a bot, one past its call, or whose mode is off', async () => {
    const ended = liveBooking({ id: '7d000000-0000-4000-8000-0000000000e1', status: 'completed' });
    const noBot = liveBooking({ id: '7d000000-0000-4000-8000-0000000000e2', recallBotId: null });
    fake.bookings.set(ended.id, ended);
    fake.bookings.set(noBot.id, noBot);
    for (const id of ['7d000000-0000-4000-8000-0000000000e9', ended.id, noBot.id]) {
      const res = await request(app()).post('/v1/bind').set(WATCHER).send({ booking_id: id, new_socket: true });
      expect(res.status).toBe(404);
      expect(res.body).toEqual({ error: 'not_found' });
    }
    env.R1_MEET_INTEGRITY = 'staff';
    expect((await request(app()).post('/v1/bind').set(WATCHER).send({ booking_id: BOOKING.id, new_socket: true })).status).toBe(404);
    expect(fake.bindings.size).toBe(0);
  });

  it('staff: a staff-trial booking is on, with capture; observe: every booking observe; audio only without the candidate video', async () => {
    env.R1_MEET_INTEGRITY = 'staff';
    fake.bookings.set(BOOKING.id, liveBooking({ staffTrial: true, videoSource: 'speaker' }));
    const staff = await request(app()).post('/v1/bind').set(WATCHER).send({ booking_id: BOOKING.id, new_socket: true });
    expect(staff.body).toMatchObject({ mode: 'on', capture: true, video: false });
    env.R1_MEET_INTEGRITY = 'observe';
    fake.bookings.set(BOOKING.id, BOOKING);
    const observe = await request(app()).post('/v1/bind').set(WATCHER).send({ booking_id: BOOKING.id, new_socket: true });
    expect(observe.body).toMatchObject({ mode: 'observe', capture: false, video: true });
  });

  it('carries the stored rules (an invalid rule falls back to its default, with one alert) and the post-call switch', async () => {
    fake.storedRules = { faces_multiple: { broken: true } };
    env.R1_MEET_INTEGRITY_POSTCALL = 'off';
    const res = await request(app()).post('/v1/bind').set(WATCHER).send({ booking_id: BOOKING.id, new_socket: true });
    expect(res.body.postcall).toBe(false);
    expect(res.body.rules.faces_multiple.action).toBe('record_and_speak');
    expect(log.error).toHaveBeenCalledWith({ error_category: 'r1_integrity_settings_invalid', error_type: 'rules' });
  });

  describe('a new socket supersedes the old one (contracts 1.6 R27, R28)', () => {
    const bind = (body: Record<string, unknown>) => request(app()).post('/v1/bind').set(WATCHER).send({ booking_id: BOOKING.id, ...body });
    const flag = (detection: string, overrides: Record<string, unknown> = {}) =>
      request(app()).post('/v1/flags').set(WATCHER).send(flagBody({ detection_id: detection, ...overrides }));
    const D = (n: number) => `7d000000-0000-4000-8000-0000000001${String(n).padStart(2, '0')}`;

    it('a reconnect counts the earlier epochs\' live flags per rule (contracts 1.7 R33: only a raise above epoch 1 carries them)', async () => {
      const first = await bind({ new_socket: true });
      expect(first.body).not.toHaveProperty('rule_counts');
      await flag(D(1));
      await flag(D(2), { ended_at: '2026-12-14T10:44:58.000Z' });
      await flag(D(3), { rule_id: 'faces_multiple' });
      const second = await bind({ new_socket: true });
      expect(second.body.epoch).toBe(2);
      expect(second.body.rule_counts).toEqual({ face_absent: 2, faces_multiple: 1 });
      // A re-bind of the same epoch carries none (R33); the next raise counts epoch 2's flag too.
      await flag(D(4), { epoch: 2 });
      expect((await bind({ epoch: 2 })).body).not.toHaveProperty('rule_counts');
      expect((await bind({ new_socket: true })).body.rule_counts).toEqual({ face_absent: 3, faces_multiple: 1 });
    });

    it('contracts 1.7 R33: the store\'s ruleCounts is never called on a first bind or a re-bind, once on a reconnect', async () => {
      const counted = () => fake.calls.filter((name) => name === 'ruleCounts').length;
      await bind({ new_socket: true });
      expect(counted()).toBe(0);
      for (let i = 0; i < 3; i += 1) expect((await bind({ epoch: 1 })).status).toBe(200);
      expect(counted()).toBe(0);
      const reconnect = await bind({ new_socket: true });
      expect(reconnect.body).toMatchObject({ epoch: 2, rule_counts: {} });
      expect(counted()).toBe(1);
      for (let i = 0; i < 3; i += 1) expect((await bind({ epoch: 2 })).body).not.toHaveProperty('rule_counts');
      expect(counted()).toBe(1);
    });

    it('never counts a post-call flag (the SQL proof is r1_integrity_contracts_v16_assert.sql V3)', async () => {
      await bind({ new_socket: true });
      fake.flags.push({ id: 'post', bookingId: BOOKING.id, origin: 'post_call', epoch: null, ruleId: 'face_absent', endedAt: null } as never);
      expect((await bind({ new_socket: true })).body.rule_counts).toEqual({});
    });

    it('the raise ends the old socket\'s open live flags, superseded, and its /flags/end stays 409 stale_epoch', async () => {
      await bind({ new_socket: true });
      await flag(D(1));
      await flag(D(2), { rule_id: 'faces_multiple', ended_at: '2026-12-14T10:44:58.000Z', measured: { faces_max: 2, ended_by: 'single_face' } });
      await bind({ new_socket: true });
      expect(fake.flags[0]).toMatchObject({ endedAt: new Date(NOW).toISOString(), measured: { absent_ratio: 0.95, frames: 40, ended_by: 'superseded' } });
      expect(fake.flags[1]).toMatchObject({ endedAt: '2026-12-14T10:44:58.000Z', measured: { faces_max: 2, ended_by: 'single_face' } });
      const late = await request(app()).post('/v1/flags/end').set(WATCHER).send({
        booking_id: BOOKING.id, epoch: 1, detection_id: D(1), ended_at: '2026-12-14T10:44:59.000Z', measured: { ended_by: 'socket_lost' },
      });
      expect(late.status).toBe(409);
      expect(late.body).toEqual({ error: 'stale_epoch' });
      expect(fake.flags[0]!.measured).toMatchObject({ ended_by: 'superseded' });
    });

    it('a failed count leaves rule_counts out with one closed alert; the bind stands', async () => {
      const { R1IntegrityStoreError } = await import('../lib/r1/meet/integrity/store.js');
      await bind({ new_socket: true });
      fake.ruleCountsFailWith = new R1IntegrityStoreError('r1_integrity_db_error');
      const res = await bind({ new_socket: true });
      expect(res.status).toBe(200);
      expect(res.body.epoch).toBe(2);
      expect(res.body).not.toHaveProperty('rule_counts');
      expect(log.error).toHaveBeenCalledWith({ error_category: 'r1_integrity_rule_counts_failed', error_type: 'r1_integrity_db_error' });
    });

    it('a stale or invalid bind reads no counts', async () => {
      await bind({ new_socket: true });
      fake.calls.length = 0;
      expect((await bind({ epoch: 5 })).status).toBe(409);
      expect(fake.calls).not.toContain('ruleCounts');
    });
  });

  it('a database failure is 503 service_unavailable with one closed log line', async () => {
    fake.failWith = new (await import('../lib/r1/meet/integrity/store.js')).R1IntegrityStoreError('r1_integrity_db_error');
    const res = await request(app()).post('/v1/bind').set(WATCHER).send({ booking_id: BOOKING.id, new_socket: true });
    expect(res.status).toBe(503);
    expect(res.body).toEqual({ error: 'service_unavailable' });
    expect(log.error).toHaveBeenCalledWith({ error_category: 'r1_integrity_route_error', error_type: 'r1_integrity_db_error' });
  });
});

describe('POST /flags', () => {
  beforeEach(bound);

  it('stores a live flag and asks Lexy to say the line (mode on): ask:<flag8>:<start ms>:say', async () => {
    const res = await request(app()).post('/v1/flags').set(WATCHER).send(flagBody());
    expect(res.status).toBe(200);
    const flag = fake.flags[0]!;
    expect(res.body).toEqual({ flag_id: flag.id, flag8: flag.id.slice(0, 8), lexy: 'asked' });
    expect(push).toHaveBeenCalledWith(BOOKING.sessionId, {
      r1_meet_int_face_absent: `ask:${flag.flag8}:${Date.parse('2026-12-14T10:44:55.000Z')}:say`,
    });
    expect(flag).toMatchObject({ mode: 'on', lexy: 'asked', epoch: 1, origin: 'live' });
  });

  it('the same detection again: the same flag, no second row, no second ask', async () => {
    const first = await request(app()).post('/v1/flags').set(WATCHER).send(flagBody());
    const again = await request(app()).post('/v1/flags').set(WATCHER).send(flagBody({ measured: { other: 1 } }));
    expect(again.body).toEqual(first.body);
    expect(fake.flags).toHaveLength(1);
    expect(push).toHaveBeenCalledTimes(1);
  });

  it('observe: stored, and Lexy only logs (log_only, :log)', async () => {
    env.R1_MEET_INTEGRITY = 'observe';
    const res = await request(app()).post('/v1/flags').set(WATCHER).send(flagBody());
    expect(res.body.lexy).toBe('log_only');
    expect(Object.values(push.mock.calls[0]![1] as Record<string, string>)[0]).toMatch(/:log$/);
  });

  it('a record-only rule, candidate_unclear and a host joiner never ask', async () => {
    const head = await request(app()).post('/v1/flags').set(WATCHER).send(flagBody({
      rule_id: 'head_turned_while_speaking', ended_at: '2026-12-14T10:44:59.000Z',
    }));
    expect(head.body.lexy).toBe('none');
    const unclear = await request(app()).post('/v1/flags').set(WATCHER).send(flagBody({
      detection_id: '7d000000-0000-4000-8000-0000000000d2', rule_id: 'candidate_unclear', engine: 'events',
      participant_role: 'provisional', participant_id: null, measured: { humans: 2, guests: 2 },
    }));
    expect(unclear.status).toBe(200);
    expect(unclear.body.lexy).toBe('none');
    fake.storedRules = { other_participant_speech: {
      enabled: true, engine: 'pb', action: 'record_and_speak', speak_after_s: 0, max_per_interview: 1, cooldown_s: 600,
      visible_to_reviewers: true, calibrating: true, thresholds: { min_speech_s: 5, window_s: 60, quiet_s: 30 },
    } };
    const host = await request(app()).post('/v1/flags').set(WATCHER).send(flagBody({
      detection_id: '7d000000-0000-4000-8000-0000000000d3', rule_id: 'other_participant_speech', participant_role: 'host', participant_id: 7,
    }));
    expect(host.body.lexy).toBe('none');
    const guest = await request(app()).post('/v1/flags').set(WATCHER).send(flagBody({
      detection_id: '7d000000-0000-4000-8000-0000000000d4', rule_id: 'other_participant_speech', participant_role: 'other', participant_id: 8,
    }));
    expect(guest.body.lexy).toBe('asked');
    expect(push).toHaveBeenCalledTimes(1);
  });

  it('caps at max_per_interview and holds the cooldown (capped)', async () => {
    const at = (s: number, n: number) => flagBody({
      detection_id: `7d000000-0000-4000-8000-0000000001${String(n).padStart(2, '0')}`,
      started_at: new Date(NOW - s * 1000).toISOString(),
    });
    expect((await request(app()).post('/v1/flags').set(WATCHER).send(at(5, 1))).body.lexy).toBe('asked');
    // Within the 180 s cooldown of the first claim.
    expect((await request(app()).post('/v1/flags').set(WATCHER).send(at(4, 2))).body.lexy).toBe('capped');
    expect(push).toHaveBeenCalledTimes(1);
  });

  it('stale: a complete flag that ended more than 120 s ago is never asked', async () => {
    const res = await request(app()).post('/v1/flags').set(WATCHER).send(flagBody({
      started_at: '2026-12-14T10:40:00.000Z', ended_at: '2026-12-14T10:42:00.000Z',
    }));
    expect(res.body.lexy).toBe('stale');
    expect(push).not.toHaveBeenCalled();
  });

  it('a booking not in a call stores the flag but never asks', async () => {
    fake.bookings.set(BOOKING.id, liveBooking({ status: 'completed' }));
    const res = await request(app()).post('/v1/flags').set(WATCHER).send(flagBody({ ended_at: '2026-12-14T10:44:58.000Z' }));
    expect(res.status).toBe(200);
    expect(res.body.lexy).toBe('none');
  });

  it('a failed push stores push_failed with one closed alert and keeps the flag', async () => {
    push.mockResolvedValueOnce('no_bridge');
    const res = await request(app()).post('/v1/flags').set(WATCHER).send(flagBody());
    expect(res.body.lexy).toBe('push_failed');
    expect(fake.flags[0]!.lexy).toBe('push_failed');
    expect(log.error).toHaveBeenCalledWith({ error_category: 'r1_integrity_push_failed', error_type: 'no_bridge' });
    push.mockRejectedValueOnce(new Error('livekit down: https://secret'));
    const thrown = await request(app()).post('/v1/flags').set(WATCHER).send(flagBody({ detection_id: '7d000000-0000-4000-8000-0000000000d5', rule_id: 'faces_multiple' }));
    expect(thrown.body.lexy).toBe('push_failed');
    expect(JSON.stringify(log.error.mock.calls)).not.toContain('secret');
  });

  it('a newer event landed meanwhile: written again with the newest state', async () => {
    let calls = 0;
    push.mockImplementation(async () => {
      calls += 1;
      if (calls === 1) {
        // Another flag of the same rule claimed while this push was in flight (a later start).
        const other = fake.flags.find((f) => f.id !== fake.flags[0]!.id);
        if (other === undefined) {
          fake.flags.push({ ...fake.flags[0]!, id: 'ffffffff-0000-4000-8000-000000000000', flag8: 'ffffffff', detectionId: 'x',
            startedAt: '2026-12-14T10:44:58.000Z', askClaimedAt: new Date(NOW).toISOString(), lexy: null });
        }
      }
      return 'ok';
    });
    await request(app()).post('/v1/flags').set(WATCHER).send(flagBody());
    expect(push).toHaveBeenCalledTimes(2);
    expect(push.mock.calls[1]![1]).toEqual({ r1_meet_int_face_absent: `ask:ffffffff:${Date.parse('2026-12-14T10:44:58.000Z')}:say` });
  });

  it('refuses: erased (409), an old epoch (409), no session yet (409), post-call without a started job (409)', async () => {
    fake.erased.add(BOOKING.sessionId!);
    expect((await request(app()).post('/v1/flags').set(WATCHER).send(flagBody())).body).toEqual({ error: 'erased' });
    fake.erased.clear();
    const stale = await request(app()).post('/v1/flags').set(WATCHER).send(flagBody({ epoch: 2 }));
    expect(stale.status).toBe(409);
    expect(stale.body).toEqual({ error: 'stale_epoch' });
    const postCall = await request(app()).post('/v1/flags').set(WATCHER).send(flagBody({ origin: 'post_call', epoch: 0, job_id: DETECTION }));
    expect(postCall.status).toBe(409);
    expect(postCall.body).toEqual({ error: 'unknown_job' });
    fake.bookings.set(BOOKING.id, liveBooking({ sessionId: null }));
    const early = await request(app()).post('/v1/flags').set(WATCHER).send(flagBody());
    expect(early.status).toBe(409);
    expect(early.body).toEqual({ error: 'no_session' });
    expect(fake.flags).toHaveLength(0);
  });

  it('validates strictly, naming the field', async () => {
    const cases: ReadonlyArray<readonly [Record<string, unknown>, string]> = [
      [{ unknown_field: 1 }, 'unknown_field'],
      [{ rule_id: 'cheating' }, 'rule_id'],
      [{ participant_id: null }, 'participant_id'],
      [{ rule_id: 'candidate_unclear', engine: 'events', participant_role: 'candidate', participant_id: null }, 'participant_id'],
      [{ measured: { name: 'Ava Smith' } }, 'measured'],
      [{ measured: { nested: { a: 1 } } }, 'measured'],
      [{ thresholds: { url: 'https://x.test/a' } }, 'thresholds'],
      [{ started_at: '2026-12-14 10:44:55' }, 'started_at'],
      [{ started_at: '2026-12-15T10:44:55.000Z' }, 'started_at'],
      [{ ended_at: '2026-12-14T10:44:00.000Z' }, 'ended_at'],
      [{ epoch: 0 }, 'epoch'],
      [{ origin: 'post_call', epoch: 0 }, 'job_id'],
      [{ engine: 'gpt' }, 'engine'],
    ];
    for (const [overrides, field] of cases) {
      const res = await request(app()).post('/v1/flags').set(WATCHER).send(flagBody(overrides));
      expect(res.status, JSON.stringify(overrides)).toBe(400);
      expect(res.body, JSON.stringify(overrides)).toEqual({ error: 'invalid_request', field });
    }
    expect(fake.flags).toHaveLength(0);
  });
});

describe('POST /flags/end', () => {
  beforeEach(bound);

  it('ends an asked open flag and pushes clear:<flag8>:<end ms>; ending twice is a no-op', async () => {
    await request(app()).post('/v1/flags').set(WATCHER).send(flagBody());
    const flag8 = fake.flags[0]!.flag8;
    const end = { booking_id: BOOKING.id, epoch: 1, detection_id: DETECTION, ended_at: '2026-12-14T10:44:59.500Z', measured: { absent_ratio: 0.9 } };
    const res = await request(app()).post('/v1/flags/end').set(WATCHER).send(end);
    expect(res.body).toEqual({ lexy: 'cleared' });
    expect(push).toHaveBeenLastCalledWith(BOOKING.sessionId, { r1_meet_int_face_absent: `clear:${flag8}:${Date.parse(end.ended_at)}` });
    expect(fake.flags[0]!.measured).toEqual({ absent_ratio: 0.9 });
    const again = await request(app()).post('/v1/flags/end').set(WATCHER).send(end);
    expect(again.body).toEqual({ lexy: 'cleared' });
    expect(push).toHaveBeenCalledTimes(2);
  });

  it('a flag Lexy was not asked about ends with lexy none; unknown detection 404; old epoch 409', async () => {
    await request(app()).post('/v1/flags').set(WATCHER).send(flagBody({ rule_id: 'still_face_in_view' }));
    const end = { booking_id: BOOKING.id, epoch: 1, detection_id: DETECTION, ended_at: '2026-12-14T10:44:59.000Z', measured: {} };
    expect((await request(app()).post('/v1/flags/end').set(WATCHER).send(end)).body).toEqual({ lexy: 'none' });
    expect((await request(app()).post('/v1/flags/end').set(WATCHER).send({ ...end, detection_id: '7d000000-0000-4000-8000-0000000000ff' })).status).toBe(404);
    expect((await request(app()).post('/v1/flags/end').set(WATCHER).send({ ...end, epoch: 2 })).body).toEqual({ error: 'stale_epoch' });
    expect(push).not.toHaveBeenCalled();
  });

  describe('measured.ended_by is a closed word (contracts 1.6 R29)', () => {
    const end = (measured: Record<string, unknown>) => ({
      booking_id: BOOKING.id, epoch: 1, detection_id: DETECTION, ended_at: '2026-12-14T10:44:59.000Z', measured,
    });

    it.each(R1_INTEGRITY_ENDED_BY.map((word) => [word]))('accepts %s and stores it', async (word) => {
      await request(app()).post('/v1/flags').set(WATCHER).send(flagBody({ rule_id: 'still_face_in_view' }));
      const res = await request(app()).post('/v1/flags/end').set(WATCHER).send(end({ duration_s: 4.5, ended_by: word }));
      expect(res.status).toBe(200);
      expect(fake.flags[0]!.measured).toEqual({ duration_s: 4.5, ended_by: word });
    });

    it.each([['face_returned'], ['CALL_END'], ['call-end'], [true], [1], ['']])('refuses %j with 400 measured, ending nothing', async (word) => {
      await request(app()).post('/v1/flags').set(WATCHER).send(flagBody({ rule_id: 'still_face_in_view' }));
      const res = await request(app()).post('/v1/flags/end').set(WATCHER).send(end({ duration_s: 4.5, ended_by: word }));
      expect(res.status).toBe(400);
      expect(res.body).toEqual({ error: 'invalid_request', field: 'measured' });
      expect(fake.flags[0]!.endedAt).toBeNull();
    });

    it('an end without ended_by stays valid (several rules end without one)', async () => {
      await request(app()).post('/v1/flags').set(WATCHER).send(flagBody({ rule_id: 'head_turned_while_speaking' }));
      expect((await request(app()).post('/v1/flags/end').set(WATCHER).send(end({ turned_s: 3 }))).status).toBe(200);
    });

    it('a flag posted already ended is held to the same list', async () => {
      const ended = { ended_at: '2026-12-14T10:44:58.000Z' };
      const bad = await request(app()).post('/v1/flags').set(WATCHER).send(flagBody({ ...ended, measured: { ended_by: 'gone' } }));
      expect(bad.status).toBe(400);
      expect(bad.body).toEqual({ error: 'invalid_request', field: 'measured' });
      expect(fake.flags).toHaveLength(0);
      const good = await request(app()).post('/v1/flags').set(WATCHER).send(flagBody({ ...ended, measured: { ended_by: 'call_end' } }));
      expect(good.status).toBe(200);
    });
  });
});

describe('POST /flags/after-check and POST /intervention', () => {
  beforeEach(bound);

  it('either side first; each set once; idempotent answers', async () => {
    await request(app()).post('/v1/flags').set(WATCHER).send(flagBody());
    const flag = fake.flags[0]!;
    const after = await request(app()).post('/v1/flags/after-check').set(WATCHER)
      .send({ booking_id: BOOKING.id, epoch: 1, flag8: flag.flag8, after_check: 'resolved', liveness_response: null });
    expect(after.body).toEqual({ ok: true });
    const report = {
      session_id: BOOKING.sessionId, rule_id: 'face_absent', flag8: flag.flag8, outcome: 'spoken', line_turn_index: 41,
      reply_turn_indexes: [42], asked_at: '2026-12-14T10:44:56.000Z', spoken_at: '2026-12-14T10:44:58.000Z', neutral_answer_used: false,
    };
    expect((await request(app()).post('/v1/intervention').set(WORKER).send(report)).body).toEqual({ ok: true });
    expect((await request(app()).post('/v1/intervention').set(WORKER).send({ ...report, outcome: 'cap', line_turn_index: null })).body).toEqual({ ok: true });
    expect(fake.interventions).toHaveLength(1);
    expect(fake.interventions[0]).toMatchObject({ outcome: 'spoken', after_check: 'resolved', line_turn_index: 41, reply_turn_indexes: [42] });
  });

  it('intervention: R4 (spoken with a null line index) accepted; a line index without spoken refused; at most 3 replies; rule must match', async () => {
    await request(app()).post('/v1/flags').set(WATCHER).send(flagBody());
    const flag = fake.flags[0]!;
    const base = {
      session_id: BOOKING.sessionId, rule_id: 'face_absent', flag8: flag.flag8, outcome: 'spoken', line_turn_index: null,
      reply_turn_indexes: [], asked_at: '2026-12-14T10:44:56.000Z', spoken_at: null, neutral_answer_used: false,
    };
    expect((await request(app()).post('/v1/intervention').set(WORKER).send({ ...base, outcome: 'cap', line_turn_index: 3 })).body)
      .toEqual({ error: 'invalid_request', field: 'line_turn_index' });
    expect((await request(app()).post('/v1/intervention').set(WORKER).send({ ...base, reply_turn_indexes: [1, 2, 3, 4] })).body)
      .toEqual({ error: 'invalid_request', field: 'reply_turn_indexes' });
    expect((await request(app()).post('/v1/intervention').set(WORKER).send({ ...base, rule_id: 'faces_multiple' })).body)
      .toEqual({ error: 'invalid_request', field: 'rule_id' });
    expect((await request(app()).post('/v1/intervention').set(WORKER).send({ ...base, flag8: '00000000' })).status).toBe(404);
    expect((await request(app()).post('/v1/intervention').set(WORKER).send(base)).body).toEqual({ ok: true });
    fake.erased.add(BOOKING.sessionId!);
    fake.interventions.length = 0;
    expect((await request(app()).post('/v1/intervention').set(WORKER).send(base)).body).toEqual({ error: 'erased' });
  });
});

describe('evidence stills', () => {
  beforeEach(async () => {
    await bound();
    await request(app()).post('/v1/flags').set(WATCHER).send(flagBody());
  });
  const urlBody = { booking_id: BOOKING.id, epoch: 1, detection_id: DETECTION, n: 1, bytes: 48211, sha256: 'a'.repeat(64) };
  const doneBody = { booking_id: BOOKING.id, epoch: 1, detection_id: DETECTION, n: 1 };
  const keyOf = () => `r1/${BOOKING.roundId}/${BOOKING.sessionId}/integrity/${fake.flags[0]!.id}-1.jpg`;

  it("a presigned PUT inside the attempt's recording prefix, never logged; done verifies the JPEG and counts it", async () => {
    const res = await request(app()).post('/v1/flags/still-url').set(WATCHER).send(urlBody);
    expect(res.status).toBe(200);
    expect(res.body).toEqual({ put_url: `https://r2.example.test/${keyOf()}?sig=secret`, headers: { 'content-type': 'image/jpeg' } });
    expect(JSON.stringify([log.info.mock.calls, log.warn.mock.calls, log.error.mock.calls])).not.toContain('sig=');
    objects[keyOf()] = { bytes: 4, body: new Uint8Array([0xff, 0xd8, 0xff, 0xe0]) };
    expect((await request(app()).post('/v1/flags/still-done').set(WATCHER).send(doneBody)).body).toEqual({ ok: true });
    expect(fake.flags[0]!.evidenceMask).toBe(1);
  });

  it('limits: n 1..3, at most 300 KB; a missing or non-JPEG upload is refused (and a bad one removed)', async () => {
    expect((await request(app()).post('/v1/flags/still-url').set(WATCHER).send({ ...urlBody, n: 4 })).body).toEqual({ error: 'invalid_request', field: 'n' });
    expect((await request(app()).post('/v1/flags/still-url').set(WATCHER).send({ ...urlBody, bytes: 300 * 1024 + 1 })).body).toEqual({ error: 'invalid_request', field: 'bytes' });
    expect((await request(app()).post('/v1/flags/still-done').set(WATCHER).send(doneBody)).body).toEqual({ error: 'invalid_request', field: 'n' });
    objects[keyOf()] = { bytes: 4, body: new Uint8Array([0x89, 0x50, 0x4e, 0x47]) };
    expect((await request(app()).post('/v1/flags/still-done').set(WATCHER).send(doneBody)).status).toBe(400);
    expect(objects[keyOf()]).toBeUndefined();
    expect(fake.flags[0]!.evidenceMask).toBe(0);
  });

  it('erased or erase-requested: 409 erased (and a still that landed is removed); no recording row: 409 no_recording; no storage: 503', async () => {
    fake.recordings.set(BOOKING.sessionId!, { ...fake.recordings.get(BOOKING.sessionId!)!, deleteRequested: true });
    expect((await request(app()).post('/v1/flags/still-url').set(WATCHER).send(urlBody)).body).toEqual({ error: 'erased' });
    objects[keyOf()] = { bytes: 4, body: new Uint8Array([0xff, 0xd8, 0xff, 0xe0]) };
    expect((await request(app()).post('/v1/flags/still-done').set(WATCHER).send(doneBody)).body).toEqual({ error: 'erased' });
    expect(objects[keyOf()]).toBeUndefined();
    fake.recordings.delete(BOOKING.sessionId!);
    expect((await request(app()).post('/v1/flags/still-url').set(WATCHER).send(urlBody)).body).toEqual({ error: 'no_recording' });
    fake.recordings.set(BOOKING.sessionId!, { status: 'ready', deleteRequested: false, bucket: 'ik-r1-recordings', prefix: `r1/${BOOKING.roundId}/${BOOKING.sessionId}/` });
    recordingEnabled = false;
    expect((await request(app()).post('/v1/flags/still-url').set(WATCHER).send(urlBody)).body).toEqual({ error: 'storage_unavailable' });
  });
});

describe('bind: the spoken interventions (ruling R8)', () => {
  beforeEach(bound);

  it("lists the current attempt's spoken rows with spoken_at, oldest first, at most 16", async () => {
    const other = '7d000000-0000-4000-8000-0000000000c9';
    for (let n = 0; n < 18; n += 1) {
      fake.interventions.push({
        session_id: BOOKING.sessionId, flag8: `aa${String(n).padStart(6, '0')}`, rule_id: 'face_absent', outcome: 'spoken',
        spoken_at: new Date(NOW - (18 - n) * 1000).toISOString(),
      });
    }
    fake.interventions.push({ session_id: BOOKING.sessionId, flag8: 'bbbbbbbb', rule_id: 'face_absent', outcome: 'spoken', spoken_at: null });
    fake.interventions.push({ session_id: BOOKING.sessionId, flag8: 'cccccccc', rule_id: 'faces_multiple', outcome: 'cleared_first', spoken_at: null });
    fake.interventions.push({ session_id: other, flag8: 'dddddddd', rule_id: 'face_absent', outcome: 'spoken', spoken_at: new Date(NOW - 60_000).toISOString() });
    const res = await request(app()).post('/v1/bind').set(WATCHER).send({ booking_id: BOOKING.id, epoch: 1 });
    expect(res.status).toBe(200);
    expect(res.body.interventions).toHaveLength(16);
    expect(res.body.interventions[0]).toEqual({ flag8: 'aa000000', rule_id: 'face_absent', spoken_at: new Date(NOW - 18_000).toISOString() });
    expect(res.body.interventions.map((row: { flag8: string }) => row.flag8)).not.toContain('bbbbbbbb');
    expect(res.body.interventions.map((row: { flag8: string }) => row.flag8)).not.toContain('dddddddd');
  });

  it('is [] before the attempt binds (no read)', async () => {
    fake.bookings.set(BOOKING.id, liveBooking({ sessionId: null }));
    const before = fake.calls.length;
    const res = await request(app()).post('/v1/bind').set(WATCHER).send({ booking_id: BOOKING.id, epoch: 1 });
    expect(res.body.interventions).toEqual([]);
    expect(fake.calls.slice(before)).not.toContain('spokenInterventions');
  });
});

describe('POST /candidate-map, POST /health, GET /live', () => {
  beforeEach(bound);

  it('candidate-map: appended, the same decision again writes nothing, an old epoch is 409', async () => {
    const body = { booking_id: BOOKING.id, epoch: 1, participant_id: 101, role: 'candidate', decided_by: 'rule', at: '2026-12-14T10:31:00.000Z' };
    expect((await request(app()).post('/v1/candidate-map').set(WATCHER).send(body)).body).toEqual({ ok: true });
    expect((await request(app()).post('/v1/candidate-map').set(WATCHER).send(body)).body).toEqual({ ok: true });
    expect(fake.candidates).toHaveLength(1);
    expect((await request(app()).post('/v1/candidate-map').set(WATCHER).send({ ...body, role: 'other', epoch: 2 })).body).toEqual({ error: 'stale_epoch' });
    const bind = await request(app()).post('/v1/bind').set(WATCHER).send({ booking_id: BOOKING.id, epoch: 1 });
    expect(bind.body.candidate_map).toEqual([{ participant_id: 101, role: 'candidate', decided_by: 'rule', at: '2026-12-14T10:31:00.000Z' }]);
  });

  it('health: one row per (booking, epoch); missing fields keep their value; a future epoch is 409; bounds', async () => {
    const body = { booking_id: BOOKING.id, epoch: 1, status: 'bound', connects: 1, frames_decoded: 10, face_enrol: 'done' };
    expect((await request(app()).post('/v1/health').set(WATCHER).send(body)).body).toEqual({ ok: true });
    expect((await request(app()).post('/v1/health').set(WATCHER).send({ booking_id: BOOKING.id, epoch: 1, frames_decoded: 20 })).body).toEqual({ ok: true });
    expect(fake.health.get(`${BOOKING.id}:1`)).toMatchObject({ status: 'bound', connects: 1, frames_decoded: 20, face_enrol: 'done', reports: 2 });
    expect((await request(app()).post('/v1/health').set(WATCHER).send({ ...body, epoch: 3 })).body).toEqual({ error: 'stale_epoch' });
    expect((await request(app()).post('/v1/health').set(WATCHER).send({ ...body, decode_errors: -1 })).body).toEqual({ error: 'invalid_request', field: 'decode_errors' });
    expect((await request(app()).post('/v1/health').set(WATCHER).send({ ...body, cam_share_ge_720_pct: 101 })).body).toEqual({ error: 'invalid_request', field: 'cam_share_ge_720_pct' });
  });

  it('health (contracts 1.6 R30): loop_lag_max_ms keeps the maximum, task_failures the latest; both optional and bounded', async () => {
    const post = (fields: Record<string, unknown>) =>
      request(app()).post('/v1/health').set(WATCHER).send({ booking_id: BOOKING.id, epoch: 1, ...fields });
    expect((await post({ connects: 1 })).body).toEqual({ ok: true });
    expect(fake.health.get(`${BOOKING.id}:1`)).not.toHaveProperty('loop_lag_max_ms');
    for (const [lag, failures] of [[120, 0], [40, 1], [300, 1], [0, 3]] as const) {
      expect((await post({ loop_lag_max_ms: lag, task_failures: failures })).body).toEqual({ ok: true });
    }
    expect(fake.health.get(`${BOOKING.id}:1`)).toMatchObject({ loop_lag_max_ms: 300, task_failures: 3, connects: 1 });
    // A report without them keeps both.
    await post({ frames_decoded: 9 });
    expect(fake.health.get(`${BOOKING.id}:1`)).toMatchObject({ loop_lag_max_ms: 300, task_failures: 3 });
    for (const [field, value] of [
      ['loop_lag_max_ms', -1], ['loop_lag_max_ms', 2_000_000_001], ['loop_lag_max_ms', 1.5], ['loop_lag_max_ms', '5'],
      ['task_failures', -1], ['task_failures', 2_000_000_001], ['task_failures', null],
    ] as const) {
      const res = await post({ [field]: value });
      expect(res.status, `${field}=${String(value)}`).toBe(400);
      expect(res.body).toEqual({ error: 'invalid_request', field });
    }
    expect((await post({ loop_lag_max_ms: 2_000_000_000, task_failures: 2_000_000_000 })).status).toBe(200);
  });

  it('live: due within 10 minutes or in a call, never a booking whose mode is off', async () => {
    const due = liveBooking({ id: '7d000000-0000-4000-8000-0000000000a1', recallBotId: '7d000000-0000-4000-8000-0000000000b1', status: 'bot_scheduled', startAt: '2026-12-14T10:56:00.000Z', endAt: '2026-12-14T11:40:00.000Z' });
    const later = liveBooking({ id: '7d000000-0000-4000-8000-0000000000a2', recallBotId: '7d000000-0000-4000-8000-0000000000b2', status: 'bot_scheduled', startAt: '2026-12-14T11:30:00.000Z', endAt: '2026-12-14T12:15:00.000Z' });
    // M044 A5 (contracts 3.8): a bot that does not stream to the watcher never keeps it awake: one whose
    // stream Recall refused (recorded not streaming), and one made with integrity off (no row).
    const refused = liveBooking({ id: '7d000000-0000-4000-8000-0000000000a3', recallBotId: '7d000000-0000-4000-8000-0000000000b3' });
    const unasked = liveBooking({ id: '7d000000-0000-4000-8000-0000000000a4', recallBotId: '7d000000-0000-4000-8000-0000000000b4', status: 'bot_scheduled', startAt: '2026-12-14T10:56:00.000Z', endAt: '2026-12-14T11:40:00.000Z' });
    for (const booking of [due, later, refused, unasked]) fake.bookings.set(booking.id, booking);
    for (const [booking, watchStream] of [[BOOKING, true], [due, true], [later, true], [refused, false]] as const) {
      await fake.store.recordBot({ recallBotId: booking.recallBotId!, bookingId: booking.id, watchStream, watchVideo: false });
    }
    const res = await request(app()).get('/v1/live').set(WATCHER);
    expect(res.body).toEqual({
      bookings: [
        { booking_id: BOOKING.id, state: 'live', join_at: '2026-12-14T10:28:00.000Z' },
        { booking_id: due.id, state: 'due', join_at: '2026-12-14T10:54:00.000Z' },
      ],
    });
    env.R1_MEET_INTEGRITY = 'staff';
    expect((await request(app()).get('/v1/live').set(WATCHER)).body).toEqual({ bookings: [] });
  });
});
