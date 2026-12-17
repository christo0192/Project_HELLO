/**
 * Vision bundle ("she sees"), API half: smoke tests (the independent tester writes the full set).
 * The switches and the bind's `scene` field, the strict S2 to S6 bodies, the enum parity with the
 * shared fixture, the S3 relay, look and keep (machine, header, epoch, timeout, caps, off), the kept
 * note (frame_bytes from the head, once, refused after an erase), the S7 utterance rows and the M2
 * column rule, and 0221 not applied yet.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';
import express from 'express';
import request from 'supertest';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createR1IntegrityInternalRouter } from '../routes/r1-integrity.js';
import { createR1IntegrityUtterancesRouter } from '../routes/r1-integrity-utterances.js';
import { createFakeIntegrity, liveBooking, type FakeIntegrity } from './support/r1-integrity-fake-store.js';
import { createFakeJobs } from './support/r1-integrity-jobs-fake.js';
import { createR1LexyPresenceRelay, R1_LEXY_SCENE_TOPIC, type R1LexyPresenceRelay } from '../lib/r1/meet/media-ports.js';
import {
  r1LexyComplimentsSwitch,
  r1LexySecondPersonSwitch,
  r1LexyVisionEffective,
  r1LexyVisionSwitch,
} from '../lib/r1/meet/integrity/switch.js';
import {
  R1_LEXY_SCENE_ENUMS,
  R1_LEXY_SCENE_LISTS,
  R1_LEXY_SCENE_SUBJECTS,
  r1LexySceneNotePostSchema,
  r1LexyScenePacket,
} from '../lib/r1/meet/integrity/scene.js';
import { createR1IntegritySceneStore, type R1IntegritySceneNoteRow, type R1IntegritySceneStore } from '../lib/r1/meet/integrity/scene-store.js';
import { createR1WatchSceneClient, type R1WatchFetch, type R1WatchSceneClient } from '../lib/r1/meet/integrity/watch-client.js';
import { createR1IntegrityUtterancesStore } from '../lib/r1/meet/integrity/utterances-store.js';
import { R1IntegrityStoreError } from '../lib/r1/meet/integrity/store.js';
import type { R1RecordingConfig } from '../lib/r1/recording/config.js';
import type { R1ObjectStore } from '../lib/r1/recording/store.js';

const here = path.dirname(fileURLToPath(import.meta.url));
const FIXTURE = path.resolve(here, '../../../r1-watch/tests/fixtures/scene_enums.json');
const SECRET = 'w'.repeat(40);
const WATCHER = { Authorization: `Bearer ${SECRET}` };
const WORKER = { Authorization: 'Bearer worker' };
const NOW = Date.parse('2026-12-14T10:45:00.000Z');
const BOOKING = liveBooking();
const STAFF = liveBooking({ id: '7d000000-0000-4000-8000-0000000000aa', staffTrial: true, sessionId: '7d000000-0000-4000-8000-0000000000a3' });
const PREFIX = `r1/${BOOKING.roundId}/${BOOKING.sessionId}/`;
const INBOUND = 'i'.repeat(40);

const NOTE = {
  faces: '1', main_face_visible: 'yes', glasses: 'yes', facial_hair: 'none', top_colour: 'blue', top_type: 'collared_shirt',
  background_kind: 'plain_wall', lighting: 'good', other_people: 'no', smiling: 'yes', hair: 'short', overall_look: 'smart_casual',
  confidence: 'high', objects: ['headphones_or_earbuds', 'phone'], accessories: ['none'],
};
const TWO = { ...NOTE, faces: '2', other_people: 'yes' };

let fake: FakeIntegrity;
let env: NodeJS.ProcessEnv;
let log: { info: ReturnType<typeof vi.fn>; warn: ReturnType<typeof vi.fn>; error: ReturnType<typeof vi.fn> };
let relay: { relay: ReturnType<typeof vi.fn>; relayScene: ReturnType<typeof vi.fn>; counts: Record<string, number>; sceneCounts: Record<string, number> };
let objects: Record<string, { bytes: number; body: Uint8Array }>;
let notes: R1IntegritySceneNoteRow[];
let sceneStore: R1IntegritySceneStore & { fail: Error | null; erased: boolean; sessions: Map<string, string>; reads: number };
let fetches: { url: string; headers: Record<string, string>; body: unknown }[];
let watcherAnswer: () => Promise<{ status: number; text(): Promise<string> }>;

const objectStore = (): R1ObjectStore => ({
  presignPut: vi.fn(async (key: string) => `https://r2.example.test/${key}?sig=secret`),
  head: vi.fn(async (key: string) => (objects[key] ? { bytes: objects[key]!.bytes, etag: 'e' } : null)),
  read: vi.fn(async (key: string) => (async function* () { yield objects[key]!.body; })()),
  remove: vi.fn(async (keys: string[]) => { for (const key of keys) delete objects[key]; }),
} as unknown as R1ObjectStore);

function fakeSceneStore() {
  const s = {
    fail: null as Error | null,
    erased: false,
    reads: 0,
    sessions: new Map<string, string>([[BOOKING.sessionId!, BOOKING.id], [STAFF.sessionId!, STAFF.id]]),
    async bookingIdOfSession(sessionId: string) {
      s.reads += 1;
      if (s.fail) throw s.fail;
      return s.sessions.get(sessionId) ?? null;
    },
    async insertNote(row: R1IntegritySceneNoteRow) {
      if (s.fail) throw s.fail;
      if (s.erased) return 'erased' as const;
      if (notes.some((n) => n.sessionId === row.sessionId && n.noteId === row.noteId)) return 'duplicate' as const;
      notes.push(row);
      return 'inserted' as const;
    },
    async noteStored(sessionId: string, noteId: string) {
      return notes.some((n) => n.sessionId === sessionId && n.noteId === noteId);
    },
  };
  return s;
}

const fetchFake: R1WatchFetch = async (url, init) => {
  fetches.push({ url, headers: { ...init.headers }, body: init.body === undefined ? undefined : JSON.parse(init.body) });
  return watcherAnswer();
};

function app(watchScene?: R1WatchSceneClient) {
  const server = express();
  server.use('/v1', express.json({ limit: '64kb' }), createR1IntegrityInternalRouter({
    store: fake.store,
    push: vi.fn(async () => 'ok' as const) as never,
    participantEvents: async () => [],
    env,
    now: () => NOW,
    log: log as never,
    workerAuth: (req, res, next) => {
      if (req.headers.authorization === WORKER.Authorization) return next();
      res.status(401).end();
    },
    recordingConfig: () => ({ enabled: true, status: 'enabled', s3: { bucket: 'ik-r1-recordings' } }) as unknown as R1RecordingConfig,
    objectStore,
    jobs: createFakeJobs(fake).store,
    pin: async () => undefined,
    presenceRelay: relay as unknown as R1LexyPresenceRelay,
    sceneStore,
    watchScene: watchScene ?? createR1WatchSceneClient({ env: () => env, fetch: fetchFake, timeoutMs: 50 }),
  }));
  return server;
}

const notePost = (overrides: Record<string, unknown> = {}) => ({
  booking_id: BOOKING.id, epoch: 1, seq: 1, note_id: '1-1', reason: 'periodic', age_ms: 900, machine: 'abc123', note: NOTE, ...overrides,
});
const bind = (bookingId = BOOKING.id) => request(app()).post('/v1/bind').set(WATCHER).send({ booking_id: bookingId, new_socket: true });
const look = (server: express.Express, overrides: Record<string, unknown> = {}) => request(server).post('/v1/scene/look').set(WORKER)
  .send({ session_id: BOOKING.sessionId, epoch: 1, machine: 'abc123', look_id: 'l1', reason: 'question', ...overrides });
const keep = (server: express.Express, overrides: Record<string, unknown> = {}) => request(server).post('/v1/scene/keep').set(WORKER)
  .send({ session_id: BOOKING.sessionId, epoch: 1, machine: 'abc123', note_id: '1-1', ...overrides });
const done = (overrides: Record<string, unknown> = {}) => ({
  booking_id: BOOKING.id, epoch: 1, note_id: '1-1', reason: 'look', note: NOTE, model: 'deepseek-vl', latency_ms: 1800, tokens_in: 900, tokens_out: 60, ...overrides,
});

beforeEach(() => {
  fake = createFakeIntegrity();
  fake.bookings.set(BOOKING.id, BOOKING);
  fake.bookings.set(STAFF.id, STAFF);
  fake.recordings.set(BOOKING.sessionId!, { status: 'ready', deleteRequested: false, bucket: 'ik-r1-recordings', prefix: PREFIX } as never);
  env = {
    R1_MEET_INTEGRITY: 'on', R1_INTEGRITY_SERVICE_SECRET: SECRET, R1_LEXY_CAMERA_TRUTH: 'on', R1_LEXY_VISION: 'on',
    R1_WATCH_URL: 'https://watch.example.test', R1_WATCH_INBOUND_SECRET: INBOUND,
  };
  log = { info: vi.fn(), warn: vi.fn(), error: vi.fn() };
  relay = { relay: vi.fn(async () => 'relayed'), relayScene: vi.fn(async () => 'relayed'), counts: {}, sceneCounts: {} };
  objects = {};
  notes = [];
  sceneStore = fakeSceneStore();
  fetches = [];
  watcherAnswer = async () => ({ status: 200, text: async () => '{"queued":true}' });
});

describe('the switches', () => {
  it('R1_LEXY_VISION reads off, staff and on; anything else is off and invalid', () => {
    expect(r1LexyVisionSwitch({})).toEqual({ setting: 'off', invalid: false });
    expect(r1LexyVisionSwitch({ R1_LEXY_VISION: ' STAFF ' })).toEqual({ setting: 'staff', invalid: false });
    expect(r1LexyVisionSwitch({ R1_LEXY_VISION: 'on' })).toEqual({ setting: 'on', invalid: false });
    expect(r1LexyVisionSwitch({ R1_LEXY_VISION: 'yes' })).toEqual({ setting: 'off', invalid: true });
    expect(r1LexyVisionEffective('on', false)).toBe(true);
    expect(r1LexyVisionEffective('staff', false)).toBe(false);
    expect(r1LexyVisionEffective('staff', true)).toBe(true);
    expect(r1LexyVisionEffective('on', true, false)).toBe(false);
    for (const read of [r1LexySecondPersonSwitch, r1LexyComplimentsSwitch]) {
      expect(read({})).toEqual({ setting: 'off', invalid: false });
      expect(read({ R1_LEXY_SECOND_PERSON: 'on', R1_LEXY_COMPLIMENTS: 'on' })).toEqual({ setting: 'on', invalid: false });
      expect(read({ R1_LEXY_SECOND_PERSON: 'maybe', R1_LEXY_COMPLIMENTS: 'maybe' })).toEqual({ setting: 'off', invalid: true });
    }
  });

  it('the bind: scene only while vision is effective, second_person from its switch; staff covers trials only', async () => {
    expect((await bind()).body.scene).toEqual({ second_person: false });
    env.R1_LEXY_SECOND_PERSON = 'on';
    expect((await bind()).body.scene).toEqual({ second_person: true });
    env.R1_LEXY_VISION = 'staff';
    expect((await bind()).body).not.toHaveProperty('scene');
    expect((await bind(STAFF.id)).body.scene).toEqual({ second_person: true });
    for (const value of ['off', 'bogus', undefined]) {
      env.R1_LEXY_VISION = value;
      expect((await bind()).body).not.toHaveProperty('scene');
    }
    env.R1_LEXY_VISION = 'on';
    env.R1_LEXY_CAMERA_TRUTH = 'off';
    expect((await bind()).body).not.toHaveProperty('scene');
    env.R1_LEXY_CAMERA_TRUTH = 'on';
    env.R1_MEET_INTEGRITY = 'observe';
    expect((await bind()).body.scene).toEqual({ second_person: true });
  });

  it('with R1_LEXY_VISION unset the bind answer is byte-identical to before', async () => {
    const withVisionOff = { ...env, R1_LEXY_VISION: undefined, R1_LEXY_SECOND_PERSON: 'on', R1_LEXY_COMPLIMENTS: 'on' };
    env = withVisionOff;
    const a = (await bind()).body;
    env = { R1_MEET_INTEGRITY: 'on', R1_INTEGRITY_SERVICE_SECRET: SECRET, R1_LEXY_CAMERA_TRUTH: 'on' };
    fake.bindings.clear(); // the same first socket (a later epoch also carries rule_counts)
    const b = (await bind()).body;
    expect(JSON.stringify(a)).toBe(JSON.stringify(b));
  });

  it('every /scene/* route is 404 before authentication while vision or the camera truth is off, reading nothing', async () => {
    for (const [name, value] of [['R1_LEXY_VISION', 'off'], ['R1_LEXY_VISION', 'nonsense'], ['R1_LEXY_CAMERA_TRUTH', 'off'], ['R1_MEET_INTEGRITY', 'off']] as const) {
      env = { ...env, R1_LEXY_VISION: 'on', R1_LEXY_CAMERA_TRUTH: 'on', R1_MEET_INTEGRITY: 'on', [name]: value };
      for (const route of ['note', 'look', 'keep', 'still-url', 'still-done']) {
        const answer = await request(app()).post(`/v1/scene/${route}`).send({ any: 'body' });
        expect(answer.status, `${name}=${value} ${route}`).toBe(404);
        expect(answer.body).toEqual({ error: 'not_found' });
      }
    }
    expect(fake.calls).toEqual([]);
    expect(sceneStore.reads).toBe(0);
    expect(fetches).toEqual([]);
    env.R1_LEXY_VISION = 'nonsense';
    env.R1_LEXY_CAMERA_TRUTH = 'on';
    env.R1_MEET_INTEGRITY = 'on';
    await request(app()).post('/v1/scene/note').send({});
    expect(log.error).toHaveBeenCalledWith({ error_category: 'r1_lexy_vision_invalid' });
  });

  it('auth: a missing watcher bearer is 401; the worker routes need the worker credential', async () => {
    expect((await request(app()).post('/v1/scene/note').send(notePost())).status).toBe(401);
    expect((await request(app()).post('/v1/scene/look').send({})).status).toBe(401);
    expect((await request(app()).post('/v1/scene/still-done').set(WORKER).send(done())).status).toBe(401);
  });
});

describe('enum parity with the shared fixture', () => {
  it('the enums, lists and subjects equal app/r1-watch/tests/fixtures/scene_enums.json', () => {
    const fixture = JSON.parse(readFileSync(FIXTURE, 'utf8'));
    expect(JSON.parse(JSON.stringify(R1_LEXY_SCENE_ENUMS))).toEqual(fixture.enums);
    expect(JSON.parse(JSON.stringify(R1_LEXY_SCENE_LISTS))).toEqual(fixture.lists);
    expect([...R1_LEXY_SCENE_SUBJECTS]).toEqual(fixture.subjects);
    expect(Object.keys(NOTE).sort()).toEqual([...Object.keys(fixture.enums), ...Object.keys(fixture.lists)].sort());
  });
});

describe('POST /scene/note', () => {
  const field = async (body: Record<string, unknown>) => (await request(app()).post('/v1/scene/note').set(WATCHER).send(body)).body;

  it('strict bodies: an extra key, a bad word, an int for a string, both note and failed, second_person without the facts', async () => {
    await bind();
    expect(await field(notePost({ extra: 1 }))).toEqual({ error: 'invalid_request', field: 'extra' });
    expect(await field(notePost({ note: { ...NOTE, glasses: 'maybe' } }))).toEqual({ error: 'invalid_request', field: 'note' });
    expect(await field(notePost({ note: { ...NOTE, faces: 1 } }))).toEqual({ error: 'invalid_request', field: 'note' });
    // An unknown key names itself (the integrity routes' convention), nested or not.
    expect(await field(notePost({ note: { ...NOTE, colour: 'red' } }))).toEqual({ error: 'invalid_request', field: 'colour' });
    expect(await field(notePost({ note: { ...NOTE, objects: ['phone', 'headphones_or_earbuds'] } }))).toEqual({ error: 'invalid_request', field: 'note' });
    expect(await field(notePost({ note: { ...NOTE, accessories: [] } }))).toEqual({ error: 'invalid_request', field: 'note' });
    expect(await field(notePost({ failed: 'timeout' }))).toEqual({ error: 'invalid_request', field: 'note' });
    expect(await field({ ...notePost(), note: undefined })).toEqual({ error: 'invalid_request', field: 'note' });
    expect(await field(notePost({ second_person: '1-1' }))).toEqual({ error: 'invalid_request', field: 'second_person' });
    expect(await field(notePost({ second_person: '1-1', note: { ...TWO, faces: '1' } }))).toEqual({ error: 'invalid_request', field: 'second_person' });
    expect(await field(notePost({ second_person: '1-1', note: { ...TWO, confidence: 'low' } }))).toEqual({ error: 'invalid_request', field: 'second_person' });
    expect(await field(notePost({ machine: 'ABC' }))).toEqual({ error: 'invalid_request', field: 'machine' });
    expect(relay.relayScene).not.toHaveBeenCalled();
  });

  it('relays the S3 packet; compliments only while its switch is on; second_person stripped while off', async () => {
    await bind();
    const ok = await request(app()).post('/v1/scene/note').set(WATCHER).send(notePost({ look_id: 'l1', second_person: '1-2', note: TWO }));
    expect(ok.body).toEqual({ relayed: true });
    const [bookingId, sessionId, packet] = relay.relayScene.mock.calls[0]!;
    expect([bookingId, sessionId]).toEqual([BOOKING.id, BOOKING.sessionId]);
    expect(packet).toEqual({ v: 1, kind: 'scene', epoch: 1, seq: 1, note_id: '1-1', reason: 'periodic', age_ms: 900, machine: 'abc123', look_id: 'l1', note: TWO });
    env.R1_LEXY_SECOND_PERSON = 'on';
    env.R1_LEXY_COMPLIMENTS = 'on';
    await request(app()).post('/v1/scene/note').set(WATCHER).send(notePost({ seq: 2, second_person: '1-2', note: TWO }));
    expect(relay.relayScene.mock.calls[1]![2]).toMatchObject({ second_person: '1-2', compliments: true });
    await request(app()).post('/v1/scene/note').set(WATCHER).send(notePost({ seq: 3, note: undefined, failed: 'no_face', reason: 'look', look_id: 'l2' }));
    expect(relay.relayScene.mock.calls[2]![2]).toEqual({ v: 1, kind: 'scene', epoch: 1, seq: 3, note_id: '1-1', reason: 'look', age_ms: 900, machine: 'abc123', look_id: 'l2', failed: 'no_face', compliments: true });
  });

  it('stale epoch is 409; no session yet is 409 no_session; a booking without vision is 404; nothing is stored', async () => {
    await bind();
    expect((await request(app()).post('/v1/scene/note').set(WATCHER).send(notePost({ epoch: 3 }))).body).toEqual({ error: 'stale_epoch' });
    const early = liveBooking({ id: '7d000000-0000-4000-8000-0000000000bb', sessionId: null });
    fake.bookings.set(early.id, early);
    await bind(early.id);
    expect((await request(app()).post('/v1/scene/note').set(WATCHER).send(notePost({ booking_id: early.id }))).body).toEqual({ error: 'no_session' });
    env.R1_LEXY_VISION = 'staff';
    expect((await request(app()).post('/v1/scene/note').set(WATCHER).send(notePost())).status).toBe(404);
    expect(notes).toEqual([]);
  });

  it('the real relay: one packet to the agent identity on r1scene, never a broadcast', async () => {
    const sent: { topic?: string; destinationIdentities?: string[]; data: string }[] = [];
    let participants: unknown[] = [{ kind: 4, identity: 'agent-1' }, { kind: 0, identity: 'meet-7d000000' }];
    const real = createR1LexyPresenceRelay({
      endpoint: () => ({ url: 'wss://lk.example.test', apiKey: 'k', apiSecret: 's' }) as never,
      rooms: () => ({
        listParticipants: async () => participants,
        sendData: async (_room, data, _kind, options) => { sent.push({ ...options, data: new TextDecoder().decode(data) }); },
      }),
    });
    const post = r1LexyScenePacket(r1LexySceneNotePostSchema().parse(notePost()), { secondPerson: false, compliments: true });
    expect(await real.relayScene(BOOKING.id, BOOKING.sessionId!, post)).toBe('relayed');
    expect(sent).toHaveLength(1);
    expect(sent[0]!.topic).toBe(R1_LEXY_SCENE_TOPIC);
    expect(sent[0]!.destinationIdentities).toEqual(['agent-1']);
    expect(JSON.parse(sent[0]!.data)).toMatchObject({ kind: 'scene', compliments: true });
    participants = [];
    expect(await real.relayScene('other', BOOKING.sessionId!, post)).toBe('no_agent');
    expect(sent).toHaveLength(1);
    expect(real.sceneCounts).toMatchObject({ relayed: 1, no_agent: 1 });
    expect(real.counts.relayed).toBe(0);
  });
});

describe('POST /scene/look and /scene/keep', () => {
  it('forwards {booking_id, epoch, look_id} to the machine with fly-force-instance-id (no list set); asked', async () => {
    await bind();
    const answer = await look(app(), { epoch: 1 });
    expect(answer.body).toEqual({ asked: true });
    expect(fetches).toHaveLength(1);
    expect(fetches[0]!.url).toBe('https://watch.example.test/v1/scene/look');
    expect(fetches[0]!.headers['fly-force-instance-id']).toBe('abc123');
    expect(fetches[0]!.headers.authorization).toBe(`Bearer ${INBOUND}`);
    expect(fetches[0]!.body).toEqual({ booking_id: BOOKING.id, epoch: 1, look_id: 'l1' });
  });

  it('a listed machine gets the header; a machine the helper refuses is stale_machine and nothing is sent', async () => {
    await bind();
    env.R1_WATCH_MACHINE_IDS = 'abc123,def456';
    expect((await look(app(), { machine: 'def456' })).body).toEqual({ asked: true });
    expect(fetches[0]!.headers['fly-force-instance-id']).toBe('def456');
    expect((await look(app(), { machine: 'zzz999' })).body).toEqual({ asked: false, why: 'stale_machine' });
    delete env.R1_WATCH_MACHINE_IDS;
    expect((await look(app(), { machine: 'ab' })).body).toEqual({ asked: false, why: 'stale_machine' });
    expect(fetches).toHaveLength(1);
  });

  it('watcher answers: 404 not_here, timeout unreachable, its closed why passes through', async () => {
    await bind();
    watcherAnswer = async () => ({ status: 404, text: async () => '{"error":"not_found"}' });
    expect((await look(app())).body).toEqual({ asked: false, why: 'not_here' });
    watcherAnswer = async () => ({ status: 200, text: async () => '{"queued":false,"why":"no_face"}' });
    expect((await look(app())).body).toEqual({ asked: false, why: 'no_face' });
    watcherAnswer = async () => ({ status: 200, text: async () => '{"queued":false,"why":"gone"}' });
    expect((await keep(app())).body).toEqual({ asked: false, why: 'gone' });
    expect((await look(app())).body).toEqual({ asked: false, why: 'unreachable' });
    watcherAnswer = () => new Promise(() => undefined);
    const slow = createR1WatchSceneClient({
      env: () => env,
      timeoutMs: 30,
      fetch: (_url, init) => new Promise((_resolve, reject) => init.signal.addEventListener('abort', () => reject(new Error('aborted')))),
    });
    expect((await look(app(slow))).body).toEqual({ asked: false, why: 'unreachable' });
    expect(fetches.filter((f) => f.url.endsWith('/v1/scene/keep'))[0]!.body).toEqual({ booking_id: BOOKING.id, epoch: 1, note_id: '1-1' });
  });

  it('a session whose booking is not live, not bound or without vision is off, and nothing is sent', async () => {
    expect((await look(app())).body).toEqual({ asked: false, why: 'off' }); // not bound yet
    await bind();
    env.R1_LEXY_VISION = 'staff';
    expect((await look(app())).body).toEqual({ asked: false, why: 'off' });
    env.R1_LEXY_VISION = 'on';
    expect((await look(app(), { session_id: '7d000000-0000-4000-8000-0000000000ff' })).body).toEqual({ asked: false, why: 'off' });
    fake.bookings.set(BOOKING.id, { ...BOOKING, status: 'completed' });
    expect((await keep(app())).body).toEqual({ asked: false, why: 'off' });
    expect(fetches).toEqual([]);
  });

  it('caps: 20 looks per session per minute, 60 keeps per session; 400 for a bad body; 503 for a store failure', async () => {
    await bind();
    const server = app();
    for (let i = 0; i < 20; i += 1) expect((await look(server)).body).toEqual({ asked: true });
    expect((await look(server)).body).toEqual({ asked: false, why: 'capped' });
    for (let i = 0; i < 60; i += 1) expect((await keep(server)).body).toEqual({ asked: true });
    expect((await keep(server)).body).toEqual({ asked: false, why: 'capped' });
    expect(fetches).toHaveLength(80);
    expect((await look(server, { reason: 'second_person' })).body).toEqual({ error: 'invalid_request', field: 'reason' });
    sceneStore.fail = new R1IntegrityStoreError('r1_integrity_db_error');
    expect((await look(server)).status).toBe(503);
  }, 60_000);
});

describe('POST /scene/still-url and /scene/still-done', () => {
  const KEY = `${PREFIX}integrity/scene-1-1.jpg`;

  it('presigns under the prefix without the capture permission; stores frame_bytes from the head, once', async () => {
    await bind();
    const url = await request(app()).post('/v1/scene/still-url').set(WATCHER).send({ booking_id: BOOKING.id, epoch: 1, note_id: '1-1', bytes: 5, sha256: 'a'.repeat(64) });
    expect(url.status).toBe(200);
    expect(url.body.put_url).toContain(KEY);
    objects[KEY] = { bytes: 41_234, body: new Uint8Array([0xff, 0xd8, 0xff, 0xe0]) };
    expect((await request(app()).post('/v1/scene/still-done').set(WATCHER).send(done())).body).toEqual({ ok: true });
    expect((await request(app()).post('/v1/scene/still-done').set(WATCHER).send(done())).body).toEqual({ ok: true });
    expect(notes).toHaveLength(1);
    expect(notes[0]).toMatchObject({ sessionId: BOOKING.sessionId, roundId: BOOKING.roundId, noteId: '1-1', frameKey: KEY, frameBytes: 41_234, reason: 'look', model: 'deepseek-vl' });
    expect(JSON.stringify([log.info.mock.calls, log.warn.mock.calls, log.error.mock.calls])).not.toContain('r2.example.test');
  });

  it('a bad still is removed and 400 still; a missing one is 400 still; an erased attempt is 409 and the frame removed', async () => {
    await bind();
    expect((await request(app()).post('/v1/scene/still-done').set(WATCHER).send(done())).body).toEqual({ error: 'invalid_request', field: 'still' });
    objects[KEY] = { bytes: 4, body: new Uint8Array([1, 2, 3, 4]) };
    expect((await request(app()).post('/v1/scene/still-done').set(WATCHER).send(done())).body).toEqual({ error: 'invalid_request', field: 'still' });
    expect(objects[KEY]).toBeUndefined();
    objects[KEY] = { bytes: 4, body: new Uint8Array([0xff, 0xd8, 0xff, 0xe0]) };
    sceneStore.erased = true;
    expect((await request(app()).post('/v1/scene/still-done').set(WATCHER).send(done())).body).toEqual({ error: 'erased' });
    expect(objects[KEY]).toBeUndefined();
    fake.recordings.set(BOOKING.sessionId!, { status: 'deleted', deleteRequested: true, bucket: 'ik-r1-recordings', prefix: PREFIX } as never);
    objects[KEY] = { bytes: 4, body: new Uint8Array([0xff, 0xd8, 0xff, 0xe0]) };
    expect((await request(app()).post('/v1/scene/still-done').set(WATCHER).send(done())).body).toEqual({ error: 'erased' });
    expect(objects[KEY]).toBeUndefined();
    expect(notes).toEqual([]);
  });

  it('0221 not applied: the insert fails closed (503 service_unavailable, one closed alert), never a 500', async () => {
    await bind();
    objects[KEY] = { bytes: 4, body: new Uint8Array([0xff, 0xd8, 0xff, 0xe0]) };
    const real = createR1IntegritySceneStore({
      from: () => ({
        upsert: () => ({ select: async () => ({ data: null, error: { code: 'PGRST205', message: "Could not find the table 'screening_v2.r1_integrity_scene_notes'" } }) }),
      }),
    } as never);
    sceneStore = Object.assign(fakeSceneStore(), { insertNote: real.insertNote });
    const answer = await request(app()).post('/v1/scene/still-done').set(WATCHER).send(done());
    expect(answer.status).toBe(503);
    expect(answer.body).toEqual({ error: 'service_unavailable' });
    expect(log.error).toHaveBeenCalledWith({ error_category: 'r1_integrity_route_error', error_type: 'r1_integrity_db_error' });
  });

  it('the cap: 60 distinct notes per booking and epoch; a known note may ask again; a bad note in still-done is 400', async () => {
    await bind();
    const server = app();
    const url = (noteId: string) => request(server).post('/v1/scene/still-url').set(WATCHER).send({ booking_id: BOOKING.id, epoch: 1, note_id: noteId, bytes: 5, sha256: 'a'.repeat(64) });
    for (let i = 1; i <= 60; i += 1) expect((await url(`1-${i}`)).status).toBe(200);
    expect((await url('1-61')).body).toEqual({ error: 'cap_reached' });
    expect((await url('1-7')).status).toBe(200);
    expect((await url('x')).body).toEqual({ error: 'invalid_request', field: 'note_id' });
    expect((await request(server).post('/v1/scene/still-url').set(WATCHER).send({ booking_id: BOOKING.id, epoch: 1, note_id: '1-1', bytes: 307_201, sha256: 'a'.repeat(64) })).body)
      .toEqual({ error: 'invalid_request', field: 'bytes' });
    expect((await request(server).post('/v1/scene/still-done').set(WATCHER).send(done({ note: { ...NOTE, hair: 'bald' } }))).body)
      .toEqual({ error: 'invalid_request', field: 'note' });
  }, 60_000);
});

describe('S7 utterances and the M2 column rule', () => {
  const S = '41000000-0000-4000-8000-000000000001';
  const R = '51000000-0000-4000-8000-000000000001';

  function db(withScene: boolean) {
    const sent: Record<string, unknown>[][] = [];
    return {
      sent,
      from: (table: string) => {
        if (table === 'call_sessions') {
          return { select: () => ({ eq: () => ({ limit: async () => ({ data: [{ id: S, interview_round_id: R }], error: null }) }) }) };
        }
        return {
          upsert: (rows: Record<string, unknown>[]) => ({
            select: async () => {
              sent.push(rows);
              // Before 0221 is applied, PostgREST refuses an unknown column.
              if (!withScene && rows.some((row) => 'note_id' in row || 'subject' in row)) {
                return { data: null, error: { code: 'PGRST204', message: "Could not find the 'note_id' column" } };
              }
              return { data: rows.map((_, i) => ({ id: `u${i}` })), error: null };
            },
          }),
        };
      },
    };
  }

  const bot = { episodeId: 'e1', flagId: null, speaker: 'bot' as const, transcriptTurnIndex: 3, text: 'hello', source: 'generated' as const, spokenAt: null, playedMs: null, interrupted: false };

  it('rows without the new fields send exactly 0219\'s 12 columns, and still insert before 0221 is applied', async () => {
    const fakeDb = db(false);
    const answer = await createR1IntegrityUtterancesStore(fakeDb as never).record(S, [{ ...bot, kind: 'face_first' }]);
    expect(answer).toEqual({ status: 'inserted', inserted: 1 });
    expect(Object.keys(fakeDb.sent[0]![0]!).sort()).toEqual(['episode_id', 'flag_id', 'interrupted', 'kind', 'played_ms', 'round_id', 'session_id', 'source', 'speaker', 'spoken_at', 'text', 'transcript_turn_index']);
  });

  it('a scene row sends 14; a mixed insert names both on every row (null where absent)', async () => {
    const fakeDb = db(true);
    await createR1IntegrityUtterancesStore(fakeDb as never).record(S, [
      { ...bot, kind: 'compliment', noteId: '1-1', subject: 'glasses' },
      { ...bot, kind: 'face_first', transcriptTurnIndex: 4 },
      { episodeId: 'e1', flagId: null, speaker: 'candidate', kind: 'candidate_held', transcriptTurnIndex: 5, spokenAt: null, playedMs: null, interrupted: false },
    ]);
    const rows = fakeDb.sent[0]!;
    for (const row of rows) expect(Object.keys(row)).toHaveLength(14);
    expect(rows.map((row) => [row.note_id, row.subject])).toEqual([['1-1', 'glasses'], [null, null], [null, null]]);
  });

  it('the route: the new kinds with their pairings; a bad pairing is 400 rows', async () => {
    const records: unknown[] = [];
    const server = express();
    server.use('/u', express.json(), createR1IntegrityUtterancesRouter({
      store: { record: async (_s, rows) => { records.push(rows); return { status: 'inserted', inserted: rows.length }; } },
      env: { R1_MEET_INTEGRITY: 'on' },
      now: () => NOW,
      log: { error: vi.fn() },
      workerAuth: (_req, _res, next) => next(),
    }));
    const row = (o: Record<string, unknown>) => ({ episode_id: 'scene-1', speaker: 'bot', transcript_turn_index: 7, text: 'Nice glasses.', source: 'generated', ...o });
    const post = (o: Record<string, unknown>) => request(server).post('/u/utterances').send({ session_id: S, rows: [row(o)] });
    expect((await post({ kind: 'compliment', note_id: '1-1', subject: 'glasses' })).body).toEqual({ ok: true, inserted: 1 });
    expect((await post({ kind: 'scene_answer' })).status).toBe(200);
    expect((await post({ kind: 'scene_answer', note_id: '1-2', subject: 'top' })).status).toBe(200);
    expect((await post({ kind: 'second_person_ask', note_id: '1-2' })).status).toBe(200);
    expect((await post({ kind: 'step_out', note_id: '1-2' })).status).toBe(200);
    expect((records[0] as Record<string, unknown>[])[0]).toMatchObject({ kind: 'compliment', noteId: '1-1', subject: 'glasses' });
    expect((records[1] as Record<string, unknown>[])[0]).not.toHaveProperty('noteId');
    for (const bad of [
      { kind: 'compliment', note_id: '1-1' },
      { kind: 'compliment', subject: 'glasses' },
      { kind: 'face_first', note_id: '1-1' },
      { kind: 'second_person_ask', note_id: '1-1', subject: 'glasses' },
      { kind: 'compliment', note_id: '1-1', subject: 'skin' },
      { kind: 'compliment', note_id: 'x', subject: 'glasses' },
    ]) {
      expect((await post(bad)).body, JSON.stringify(bad)).toEqual({ error: 'invalid_request', field: 'rows' });
    }
    expect((await request(server).post('/u/utterances').send({ session_id: S, rows: [{ episode_id: 'e', speaker: 'candidate', kind: 'candidate_held', transcript_turn_index: 8, note_id: '1-1' }] })).body)
      .toEqual({ error: 'invalid_request', field: 'note_id' });
  });
});

describe('the tester\'s D1, D2, D3, D3b fixes (the status words)', () => {
  const KEY = `${PREFIX}integrity/scene-1-1.jpg`;
  const S = '41000000-0000-4000-8000-000000000002';
  const R = '51000000-0000-4000-8000-000000000002';
  const JPEG = new Uint8Array([0xff, 0xd8, 0xff, 0xe0]);
  const urlPost = (o: Record<string, unknown> = {}) => request(app()).post('/v1/scene/still-url').set(WATCHER)
    .send({ booking_id: BOOKING.id, epoch: 1, note_id: '1-1', bytes: 5, sha256: 'a'.repeat(64), ...o });

  it('D3: a note id of another epoch is 400 note_id on both still routes, after the fence and before the recording is read', async () => {
    await bind();
    fake.calls.length = 0;
    expect((await urlPost({ note_id: '2-1' })).body).toEqual({ error: 'invalid_request', field: 'note_id' });
    objects[`${PREFIX}integrity/scene-2-1.jpg`] = { bytes: 4, body: JPEG };
    expect((await request(app()).post('/v1/scene/still-done').set(WATCHER).send(done({ note_id: '2-1' }))).body)
      .toEqual({ error: 'invalid_request', field: 'note_id' });
    expect(fake.calls).not.toContain('recording');
    expect(notes).toEqual([]);
    // A stale epoch is still 409 stale_epoch (the fence first).
    expect((await urlPost({ epoch: 2 })).body).toEqual({ error: 'stale_epoch' });
  });

  it('D3b: once stored, still-url is 409 stored and signs nothing; a failed stored read is "not stored"', async () => {
    await bind();
    objects[KEY] = { bytes: 4, body: JPEG };
    expect((await request(app()).post('/v1/scene/still-done').set(WATCHER).send(done())).body).toEqual({ ok: true });
    // A fresh router (another machine, or after a deploy) asks the database.
    expect((await urlPost()).body).toEqual({ error: 'stored' });
    sceneStore.noteStored = async () => false;
    expect((await urlPost({ note_id: '1-2' })).status).toBe(200);
    // The real store: a failed or refused read is false, never a throw.
    const real = createR1IntegritySceneStore({
      from: () => ({ select: () => ({ eq: () => ({ eq: () => ({ limit: async () => ({ data: null, error: { code: 'PGRST205', message: 'x' } }) }) }) }) }),
    } as never);
    expect(await real.noteStored(BOOKING.sessionId!, '1-1')).toBe(false);
    const thrown = createR1IntegritySceneStore({ from: () => { throw new Error('down'); } } as never);
    expect(await thrown.noteStored(BOOKING.sessionId!, '1-1')).toBe(false);
  });

  it('D2: 503 (table missing) and 409 no_session both remove the uploaded frame', async () => {
    await bind();
    objects[KEY] = { bytes: 4, body: JPEG };
    sceneStore.fail = new R1IntegrityStoreError('r1_integrity_db_error');
    expect((await request(app()).post('/v1/scene/still-done').set(WATCHER).send(done())).status).toBe(503);
    expect(objects[KEY]).toBeUndefined();
    sceneStore.fail = null;
    objects[KEY] = { bytes: 4, body: JPEG };
    sceneStore.insertNote = async () => 'not_found';
    expect((await request(app()).post('/v1/scene/still-done').set(WATCHER).send(done())).body).toEqual({ error: 'no_session' });
    expect(objects[KEY]).toBeUndefined();
  });

  function preDb() {
    const upserts: Record<string, unknown>[][] = [];
    const stored: Record<string, unknown>[] = [];
    return {
      upserts,
      stored,
      from: (table: string) => (table === 'call_sessions'
        ? { select: () => ({ eq: () => ({ limit: async () => ({ data: [{ id: S, interview_round_id: R }], error: null }) }) }) }
        : {
          upsert: (rows: Record<string, unknown>[]) => ({
            select: async () => {
              upserts.push(rows);
              if (rows.some((row) => 'note_id' in row)) return { data: null, error: { code: 'PGRST204', message: 'no note_id column' } };
              if (rows.some((row) => row.kind === 'scene_answer' || row.kind === 'compliment')) return { data: null, error: { code: '23514', message: 'check' } };
              stored.push(...rows);
              return { data: rows.map((_, i) => ({ id: `u${i}` })), error: null };
            },
          }),
        }),
    };
  }
  const row = (o: Record<string, unknown>) => ({ episode_id: 'scene-1', speaker: 'bot', text: 'Nice glasses.', source: 'generated', ...o });
  const held = (turn: number) => ({ episode_id: 'scene-1', speaker: 'candidate', kind: 'candidate_held', transcript_turn_index: turn });
  function utterApp(db: ReturnType<typeof preDb>, errors: unknown[]) {
    const server = express();
    server.use('/u', express.json(), createR1IntegrityUtterancesRouter({
      store: createR1IntegrityUtterancesStore(db as never),
      env: { R1_MEET_INTEGRITY: 'on' },
      now: () => NOW,
      log: { error: (meta) => { errors.push(meta); } },
      workerAuth: (_req, _res, next) => next(),
    }));
    return server;
  }

  it('D1: before 0221, the 0219 rows are retried ONCE with 12 columns; one alert with the dropped count only', async () => {
    const db = preDb();
    const errors: unknown[] = [];
    const answer = await request(utterApp(db, errors)).post('/u/utterances').send({ session_id: S, rows: [
      held(41), held(43), row({ kind: 'step_out', note_id: '1-3', transcript_turn_index: 44 }),
      row({ kind: 'compliment', note_id: '1-3', subject: 'glasses', transcript_turn_index: 46 }),
    ] });
    expect(answer.status).toBe(200);
    expect(answer.body).toEqual({ ok: true, inserted: 3 });
    expect(db.upserts).toHaveLength(2);
    expect(db.upserts[1]!.map((r) => Object.keys(r).length)).toEqual([12, 12, 12]);
    expect(db.stored.map((r) => r.kind)).toEqual(['candidate_held', 'candidate_held', 'step_out']);
    expect(errors).toEqual([{ error_category: 'r1_integrity_scene_rows_dropped', count: 1 }]);
  });

  it('D1: a post of scene rows only stores nothing, answers 200, and is never retried', async () => {
    const db = preDb();
    const errors: unknown[] = [];
    const answer = await request(utterApp(db, errors)).post('/u/utterances').send({ session_id: S, rows: [
      row({ kind: 'scene_answer', transcript_turn_index: 50 }),
      row({ kind: 'compliment', note_id: '1-3', subject: 'glasses', transcript_turn_index: 52 }),
    ] });
    expect(answer.body).toEqual({ ok: true, inserted: 0 });
    expect(db.upserts).toHaveLength(1);
    expect(errors).toEqual([{ error_category: 'r1_integrity_scene_rows_dropped', count: 2 }]);
  });

  it('D1: an unrelated database error is still a 503 (no fallback without a scene row)', async () => {
    const db = preDb();
    const errors: unknown[] = [];
    db.from = ((orig) => (table: string) => (table === 'call_sessions' ? orig(table)
      : { upsert: () => ({ select: async () => ({ data: null, error: { code: '23514', message: 'check' } }) }) }))(db.from) as never;
    const answer = await request(utterApp(db, errors)).post('/u/utterances').send({ session_id: S, rows: [held(41)] });
    expect(answer.status).toBe(503);
  });
});
