/**
 * The vision bundle ("she sees"), API half, tested independently of its builder. Written from the
 * specification (C:/tmp/lexy-vision/briefs/sees-api.md, sees-order.md seams S1 to S7, pr12-notes.md);
 * the implementation was read only to find how to drive it.
 *
 *  1. The switches: R1_LEXY_VISION, R1_LEXY_SECOND_PERSON, R1_LEXY_COMPLIMENTS read per request; the
 *     matrix R1_MEET_INTEGRITY x R1_LEXY_CAMERA_TRUTH x R1_LEXY_VISION x booking kind on the bind (S1),
 *     /scene/note and /scene/look.
 *  2. Switched off = byte-for-byte as before: the bind, the presence packet, nothing sent or read.
 *  3. Every /scene/* route: 404 before authentication having read nothing, then the right bearer.
 *  4. POST /scene/note (S2 -> S3): the strict body, the fence, the relay packet, the two switches.
 *  5. The relay: agent identity only on r1scene, never a broadcast, the cache, two machines.
 *  6. POST /scene/look and /scene/keep (S4, S5): resolution, the machine rule, forwarding, every
 *     answer of the watcher, the caps, the 1.5 s cap on the production client.
 *  7. POST /scene/still-url and /scene/still-done (S6): who may store, the key, the signed URL, the
 *     cap, verification, the one row with frame_bytes from the stored object, erase, a missing table.
 *  8. Privacy: closed log words only, nothing stored but kept notes, the shared database client never
 *     touched.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import express from 'express';
import request from 'supertest';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

// Any use of the shared database client is recorded (the scene routes must never use it directly).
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
import { createR1LexyPresenceRelay, type R1LexyPresenceRelay, type R1LexyPresenceRoomClient } from '../lib/r1/meet/media-ports.js';
import {
  r1LexyComplimentsSwitch,
  r1LexySecondPersonSwitch,
  r1LexyVisionEffective,
  r1LexyVisionSwitch,
} from '../lib/r1/meet/integrity/switch.js';
import { createR1IntegritySceneStore } from '../lib/r1/meet/integrity/scene-store.js';
import { createR1WatchSceneClient, type R1WatchFetch } from '../lib/r1/meet/integrity/watch-client.js';
import { MemoryR1ObjectStore, parseMemoryUrl } from '../lib/r1/recording/memory-store.js';
import { recordingPrefix } from '../lib/r1/recording/keys.js';
import { roomNameForSession } from '../lib/room-provisioning.js';
import type { LiveKitEndpoint } from '../lib/livekit-endpoints.js';
import type { R1RecordingConfig } from '../lib/r1/recording/config.js';
import type { R1ObjectStore } from '../lib/r1/recording/store.js';

// ── fixtures ─────────────────────────────────────────────────────────────────────────────────────

const SECRET = 'f'.repeat(48); // the watcher's bearer (R1_INTEGRITY_SERVICE_SECRET)
const WORKER = 'k'.repeat(48); // the voice worker's bearer (WORKER_CONTEXT_SECRET)
const WATCH_SECRET = 'W'.repeat(40); // the API's bearer towards the watcher (R1_WATCH_INBOUND_SECRET)
const WATCH_URL = 'https://watch.example.test';
const MACHINE = 'e784079b449483';
const BEARER = { Authorization: `Bearer ${SECRET}` };
const WORKER_BEARER = { Authorization: `Bearer ${WORKER}` };
const T0 = Date.parse('2026-12-18T10:45:00.000Z');
const BUCKET = 'ik-r1-recordings';
const PLAIN = liveBooking({
  id: '7f000000-0000-4000-8000-00000000a001',
  sessionId: '7f000000-0000-4000-8000-00000000a003',
  roundId: '7f000000-0000-4000-8000-00000000a004',
});
const STAFF = liveBooking({
  id: '7f000000-0000-4000-8000-00000000b001',
  sessionId: '7f000000-0000-4000-8000-00000000b003',
  roundId: '7f000000-0000-4000-8000-00000000b004',
  staffTrial: true,
});
type Booking = typeof PLAIN;
const prefixOf = (b: Booking) => recordingPrefix(b.roundId!, b.sessionId!);
const frameKey = (b: Booking, noteId: string) => `${prefixOf(b)}integrity/scene-${noteId}.jpg`;
const jpeg = (size: number) => { const b = new Uint8Array(size); b.set([0xff, 0xd8, 0xff, 0xe0].slice(0, size)); return b; };
const ENDPOINT = { url: 'wss://lk.example.test', apiKey: 'k', apiSecret: 's', target: 'r1' } as LiveKitEndpoint;
const ENABLED = { enabled: true, status: 'enabled', s3: { bucket: BUCKET } } as unknown as R1RecordingConfig;
const AGENT = 'agent-AJ_scene1';

/** The NOTE: exactly the 15 keys of the lab's normalised `validate_note`. */
const NOTE = Object.freeze({
  faces: '1', main_face_visible: 'yes', glasses: 'yes', facial_hair: 'none', top_colour: 'blue', top_type: 'collared_shirt',
  background_kind: 'plain_wall', lighting: 'good', other_people: 'no', smiling: 'yes', hair: 'short', overall_look: 'smart_casual',
  confidence: 'high', objects: ['headphones_or_earbuds', 'phone'], accessories: ['watch'],
});
const TWO = Object.freeze({ ...NOTE, faces: '2', other_people: 'yes' });

/** The enum block of sees-order.md, typed in from the specification (the fixture must equal it). */
const SPEC = {
  enums: {
    faces: ['0', '1', '2', '3+'], main_face_visible: ['yes', 'no', 'unsure'], glasses: ['yes', 'no', 'unsure'],
    facial_hair: ['none', 'stubble', 'beard', 'moustache', 'unsure'],
    top_colour: ['black', 'white', 'grey', 'blue', 'green', 'red', 'yellow', 'orange', 'pink', 'purple', 'brown', 'beige', 'multicoloured', 'unsure'],
    top_type: ['collared_shirt', 't_shirt', 'sweater_or_hoodie', 'jacket_or_blazer', 'kurta_or_tunic', 'dress_or_top', 'other', 'not_visible', 'unsure'],
    background_kind: ['plain_wall', 'room', 'shelves', 'window', 'outdoors', 'virtual_or_blurred', 'unsure'],
    lighting: ['good', 'dim', 'backlit'], other_people: ['yes', 'no', 'unsure'], smiling: ['yes', 'no', 'unsure'],
    hair: ['short', 'medium', 'long', 'tied_back', 'covered', 'not_visible', 'unsure'],
    overall_look: ['formal', 'smart_casual', 'casual', 'unsure'], confidence: ['high', 'low'],
  } as Record<string, string[]>,
  lists: {
    objects: ['phone', 'headphones_or_earbuds', 'papers_or_book', 'second_screen', 'cup_or_bottle', 'microphone', 'plant', 'picture_or_poster', 'lamp'],
    accessories: ['earrings', 'necklace', 'watch', 'ring', 'bracelet', 'none', 'unsure'],
  } as Record<string, string[]>,
};

// ── the kept-note table (0221) as a fake client, so the real scene store runs ────────────────────

type Row = Record<string, unknown>;
const SCENE_COLUMNS = ['session_id', 'round_id', 'note_id', 'epoch', 'reason', 'note', 'frame_key', 'frame_bytes', 'model', 'latency_ms', 'tokens_in', 'tokens_out'];
interface SceneDb {
  notes: Row[];
  /** Every call: table, method, arguments. */
  calls: Array<{ table: string; method: string; args: unknown[] }>;
  erased: Set<string>;
  /** (session, round) pairs that are R1 attempts. */
  attempts: Set<string>;
  /** 0221 not applied: the table is not in the schema cache. */
  missingTable: boolean;
  failReads: boolean;
  /** Extra rows for the session lookup (duplicates). */
  extraBookings: Array<{ id: string; session_id: string }>;
  from(table: string): unknown;
}

function sceneDbFor(fakeRef: () => FakeIntegrity): SceneDb {
  const sdb: SceneDb = {
    notes: [], calls: [], erased: new Set(), attempts: new Set(), missingTable: false, failReads: false, extraBookings: [],
    from: () => undefined,
  };
  sdb.from = (table: string) => {
    const filters: Array<[string, unknown]> = [];
    let upsert: { rows: Row[]; options: Record<string, unknown> } | null = null;
    const record = (method: string, args: unknown[]) => sdb.calls.push({ table, method, args });
    record('from', []);
    const answer = (): { data: unknown; error: unknown } => {
      if (table === 'r1_meet_bookings' && !upsert) {
        if (sdb.failReads) return { data: null, error: { code: '57014', message: 'canceling statement due to statement timeout' } };
        const rows = [...fakeRef().bookings.values()].map((b) => ({ id: b.id, session_id: b.sessionId })).concat(sdb.extraBookings);
        return { data: rows.filter((r) => filters.every(([k, v]) => (r as Row)[k] === v)).map((r) => ({ id: r.id })), error: null };
      }
      if (table !== 'r1_integrity_scene_notes' || !upsert) return { data: null, error: { code: '42501', message: `unexpected ${table}` } };
      if (sdb.missingTable) return { data: null, error: { code: 'PGRST205', message: "Could not find the table 'screening_v2.r1_integrity_scene_notes' in the schema cache" } };
      const inserted: Row[] = [];
      for (const row of upsert.rows) {
        // 0221's CHECKs.
        const s = (v: unknown) => (typeof v === 'string' ? v : '');
        const n = (v: unknown) => (typeof v === 'number' && Number.isInteger(v) ? v : Number.NaN);
        const bad = !/^[0-9]{1,6}-[0-9]{1,6}$/.test(s(row.note_id)) || !(n(row.epoch) >= 1)
          || !['first', 'periodic', 'change', 'look', 'second_person'].includes(s(row.reason))
          || typeof row.note !== 'object' || row.note === null || Array.isArray(row.note) || JSON.stringify(row.note).length > 2048
          || !(s(row.frame_key).length >= 1 && s(row.frame_key).length <= 512)
          || !(n(row.frame_bytes) >= 1 && n(row.frame_bytes) <= 307_200)
          || !(s(row.model).length >= 1 && s(row.model).length <= 64)
          || !(n(row.latency_ms) >= 0 && n(row.latency_ms) <= 60_000)
          || !(n(row.tokens_in) >= 0 && n(row.tokens_in) <= 100_000)
          || !(n(row.tokens_out) >= 0 && n(row.tokens_out) <= 10_000);
        if (bad) return { data: null, error: { code: '23514', message: 'new row violates check constraint' } };
        // The BEFORE INSERT guard, then the foreign key, then the unique key (ON CONFLICT DO NOTHING).
        if (sdb.erased.has(s(row.session_id))) return { data: null, error: { code: 'P0001', message: 'r1_integrity_erased' } };
        if (!sdb.attempts.has(`${s(row.session_id)}|${s(row.round_id)}`)) {
          return { data: null, error: { code: '23503', message: 'insert or update on table "r1_integrity_scene_notes" violates foreign key constraint "fk_r1_integrity_scene_notes_attempt"' } };
        }
        const clash = sdb.notes.some((o) => o.session_id === row.session_id && o.note_id === row.note_id);
        if (clash && !(upsert.options.ignoreDuplicates === true && upsert.options.onConflict === 'session_id,note_id')) {
          return { data: null, error: { code: '23505', message: 'duplicate key value violates unique constraint "uq_r1_integrity_scene_notes_note"' } };
        }
        if (clash) continue;
        const stored = { ...row, id: `n-${sdb.notes.length + 1}` };
        sdb.notes.push(stored);
        inserted.push({ id: stored.id });
      }
      return { data: inserted, error: null };
    };
    const q: Record<string, unknown> = {};
    const chain = (method: string) => (...args: unknown[]) => { record(method, args); return q; };
    q.select = chain('select');
    q.limit = chain('limit');
    q.eq = (...args: unknown[]) => { record('eq', args); filters.push([String(args[0]), args[1]]); return q; };
    q.upsert = (rows: Row[], options: Record<string, unknown>) => { record('upsert', [rows, options]); upsert = { rows, options: options ?? {} }; return q; };
    for (const m of ['insert', 'update', 'delete']) q[m] = (...args: unknown[]) => { record(m, args); return q; };
    q.then = (resolve: (v: unknown) => unknown, reject?: (e: unknown) => unknown) => Promise.resolve(answer()).then(resolve, reject);
    return q;
  };
  return sdb;
}

// ── the harness ──────────────────────────────────────────────────────────────────────────────────

type Log = { info: ReturnType<typeof vi.fn>; warn: ReturnType<typeof vi.fn>; error: ReturnType<typeof vi.fn> };
interface Sent { room: string; text: string; kind: unknown; options: { topic?: string; destinationIdentities?: string[] } }

let fake: FakeIntegrity;
let sdb: SceneDb;
let env: NodeJS.ProcessEnv;
let log: Log;
let clock: number;
let objects: MemoryR1ObjectStore;
let config: () => R1RecordingConfig;
let participants: unknown[];
let sent: Sent[];
let rooms: { listParticipants: ReturnType<typeof vi.fn>; sendData: ReturnType<typeof vi.fn> };
let relay: R1LexyPresenceRelay;
let fetchCalls: Array<{ url: string; method: string; headers: Record<string, string>; body: unknown; redirect: string }>;
let fetchReply: (url: string) => Promise<Awaited<ReturnType<R1WatchFetch>>>;

const json = (status: number, body: unknown) => async () => ({ status, body: null, text: async () => (typeof body === 'string' ? body : JSON.stringify(body)) });
const fakeFetch: R1WatchFetch = async (url, init) => {
  fetchCalls.push({ url, method: init.method, headers: { ...init.headers }, body: init.body === undefined ? undefined : JSON.parse(init.body), redirect: init.redirect });
  return fetchReply(url);
};

function newRelay(): R1LexyPresenceRelay {
  return createR1LexyPresenceRelay({ now: () => clock, endpoint: () => ENDPOINT, rooms: () => rooms as unknown as R1LexyPresenceRoomClient });
}

function router(options: { relay?: R1LexyPresenceRelay; watch?: 'default' | 'fake'; objectStore?: () => R1ObjectStore } = {}) {
  const server = express();
  server.use('/v1', express.json({ limit: '64kb' }), createR1IntegrityInternalRouter({
    store: fake.store,
    push: vi.fn(async () => 'ok' as const) as never,
    participantEvents: async () => [],
    env,
    now: () => clock,
    log: log as never,
    recordingConfig: () => config(),
    objectStore: options.objectStore ?? (() => objects),
    jobs: createFakeJobs(fake).store,
    pin: async () => undefined,
    presenceRelay: options.relay ?? relay,
    sceneStore: createR1IntegritySceneStore(sdb as never),
    ...(options.watch === 'default' ? {} : { watchScene: createR1WatchSceneClient({ env: () => env, fetch: fakeFetch }) }),
  }));
  return server;
}

interface Switches { meet?: string; camera?: string; vision?: string; second?: string; compliments?: string; secret?: string; machines?: string; watchUrl?: string | null }
function setEnv(values: Switches): void {
  for (const key of Object.keys(env)) delete env[key];
  if (values.meet !== undefined) env.R1_MEET_INTEGRITY = values.meet;
  if (values.camera !== undefined) env.R1_LEXY_CAMERA_TRUTH = values.camera;
  if (values.vision !== undefined) env.R1_LEXY_VISION = values.vision;
  if (values.second !== undefined) env.R1_LEXY_SECOND_PERSON = values.second;
  if (values.compliments !== undefined) env.R1_LEXY_COMPLIMENTS = values.compliments;
  if (values.machines !== undefined) env.R1_WATCH_MACHINE_IDS = values.machines;
  env.R1_INTEGRITY_SERVICE_SECRET = values.secret ?? SECRET;
  if (values.watchUrl !== null) env.R1_WATCH_URL = values.watchUrl ?? WATCH_URL;
  env.R1_WATCH_INBOUND_SECRET = WATCH_SECRET;
}

const noteBody = (over: Record<string, unknown> = {}): Record<string, unknown> => ({
  booking_id: PLAIN.id, epoch: 1, seq: 1, note_id: '1-1', reason: 'first', age_ms: 400, machine: MACHINE, note: { ...NOTE }, ...over,
});
const lookBody = (over: Record<string, unknown> = {}): Record<string, unknown> => ({
  session_id: PLAIN.sessionId, epoch: 1, machine: MACHINE, look_id: 'lk1', reason: 'question', ...over,
});
const keepBody = (over: Record<string, unknown> = {}): Record<string, unknown> => ({
  session_id: PLAIN.sessionId, epoch: 1, machine: MACHINE, note_id: '1-1', ...over,
});
const urlBody = (over: Record<string, unknown> = {}): Record<string, unknown> => ({
  booking_id: PLAIN.id, epoch: 1, note_id: '1-1', bytes: 5000, sha256: 'a'.repeat(64), ...over,
});
const doneBody = (over: Record<string, unknown> = {}): Record<string, unknown> => ({
  booking_id: PLAIN.id, epoch: 1, note_id: '1-1', reason: 'look', note: { ...NOTE }, model: 'deepseek-vl2', latency_ms: 1800, tokens_in: 900, tokens_out: 60, ...over,
});
const bindNew = (app: express.Express, id: string) => request(app).post('/v1/bind').set(BEARER).send({ booking_id: id, new_socket: true });
const post = (app: express.Express, path: string, body: unknown, headers: Record<string, string> = path === '/v1/scene/look' || path === '/v1/scene/keep' ? WORKER_BEARER : BEARER) =>
  request(app).post(path).set(headers).send(body as object);
const packets = () => sent.filter((s) => s.options.topic === 'r1scene').map((s) => JSON.parse(s.text) as Record<string, unknown>);

function allLogs(): Record<string, unknown>[] {
  return [...log.info.mock.calls, ...log.warn.mock.calls, ...log.error.mock.calls].map((c) => c[0] as Record<string, unknown>);
}

beforeEach(() => {
  fake = createFakeIntegrity();
  fake.bookings.set(PLAIN.id, PLAIN);
  fake.bookings.set(STAFF.id, STAFF);
  sdb = sceneDbFor(() => fake);
  for (const b of [PLAIN, STAFF]) {
    fake.recordings.set(b.sessionId!, { status: 'ready', deleteRequested: false, bucket: BUCKET, prefix: prefixOf(b) });
    sdb.attempts.add(`${b.sessionId}|${b.roundId}`);
  }
  env = {};
  setEnv({ meet: 'on', camera: 'on', vision: 'on' });
  log = { info: vi.fn(), warn: vi.fn(), error: vi.fn() };
  clock = T0;
  objects = new MemoryR1ObjectStore({ bucket: BUCKET, now: () => clock });
  config = () => ENABLED;
  participants = [{ identity: 'meet-bridge-cand', kind: 0 }, { identity: AGENT, kind: 4 }];
  sent = [];
  rooms = {
    listParticipants: vi.fn(async () => participants),
    sendData: vi.fn(async (room: string, data: Uint8Array, kind: unknown, options: Sent['options']) => {
      sent.push({ room, text: new TextDecoder().decode(data), kind, options });
    }),
  };
  relay = newRelay();
  fetchCalls = [];
  fetchReply = json(200, { queued: true });
  db.touched.length = 0;
  vi.stubEnv('WORKER_CONTEXT_SECRET', WORKER);
});
afterEach(() => {
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
});

// ── 1. the switches ──────────────────────────────────────────────────────────────────────────────

describe('1. the switches', () => {
  it('R1_LEXY_VISION: off | staff | on, trimmed and in any case; everything else is off and invalid; never throws', () => {
    const cases: Array<[unknown, string, boolean]> = [
      [undefined, 'off', false], ['', 'off', false], ['   ', 'off', false], ['off', 'off', false], ['OFF', 'off', false],
      ['staff', 'staff', false], [' Staff ', 'staff', false], ['on', 'on', false], ['ON', 'on', false], ['on\n', 'on', false],
      ['true', 'off', true], ['1', 'off', true], ['yes', 'off', true], ['log', 'off', true], ['everyone', 'off', true],
      ['on staff', 'off', true], ['0n', 'off', true], ['onn', 'off', true], ['staff,on', 'off', true], [5, 'off', true], [{}, 'off', true],
    ];
    for (const [value, setting, invalid] of cases) {
      const source = value === undefined ? {} : { R1_LEXY_VISION: value as string };
      expect(r1LexyVisionSwitch(source), JSON.stringify(value)).toEqual({ setting, invalid });
    }
    const hostile = new Proxy({}, { get() { throw new Error('no'); } }) as NodeJS.ProcessEnv;
    expect(() => r1LexyVisionSwitch(hostile)).not.toThrow();
    expect(r1LexyVisionSwitch(hostile).setting).toBe('off');
  });

  it('R1_LEXY_SECOND_PERSON and R1_LEXY_COMPLIMENTS: off | on only (staff is invalid there); never throw', () => {
    for (const [fn, name] of [[r1LexySecondPersonSwitch, 'R1_LEXY_SECOND_PERSON'], [r1LexyComplimentsSwitch, 'R1_LEXY_COMPLIMENTS']] as const) {
      const cases: Array<[unknown, string, boolean]> = [
        [undefined, 'off', false], ['', 'off', false], [' ', 'off', false], ['off', 'off', false], ['Off', 'off', false],
        ['on', 'on', false], [' ON ', 'on', false], ['staff', 'off', true], ['true', 'off', true], ['1', 'off', true], ['enabled', 'off', true], [7, 'off', true],
      ];
      for (const [value, setting, invalid] of cases) {
        const source = value === undefined ? {} : { [name]: value as string };
        expect(fn(source), `${name}=${JSON.stringify(value)}`).toEqual({ setting, invalid });
      }
      const hostile = new Proxy({}, { get() { throw new Error('no'); } }) as NodeJS.ProcessEnv;
      expect(fn(hostile).setting).toBe('off');
    }
  });

  it('who has vision: on = every booking, staff = staff trials only, off = nobody, never without the camera truth', () => {
    for (const staff of [true, false]) {
      expect(r1LexyVisionEffective('on', staff, true)).toBe(true);
      expect(r1LexyVisionEffective('staff', staff, true)).toBe(staff);
      expect(r1LexyVisionEffective('off', staff, true)).toBe(false);
      for (const s of ['on', 'staff', 'off'] as const) expect(r1LexyVisionEffective(s, staff, false)).toBe(false);
    }
  });

  type Meet = 'off' | 'staff' | 'on' | 'observe';
  const meetOf = (v: string | undefined): Meet => (v === 'staff' || v === 'on' || v === 'observe' ? v : 'off');
  const cameraOf = (v: string | undefined) => (v === 'staff' || v === 'on' ? v : 'off');
  const visionOf = (v: string | undefined) => {
    const w = (v ?? '').trim().toLowerCase();
    return w === 'staff' || w === 'on' ? w : 'off';
  };
  function model(meet: string | undefined, camera: string | undefined, vision: string | undefined, staffTrial: boolean) {
    const m = meetOf(meet);
    const integrity = m === 'on' || m === 'observe' ? m : m === 'staff' && staffTrial ? 'on' : 'off';
    const c = cameraOf(camera);
    const cameraEff = c === 'on' || (c === 'staff' && staffTrial);
    const v = visionOf(vision);
    const visionEff = integrity !== 'off' && cameraEff && (v === 'on' || (v === 'staff' && staffTrial));
    const gate = m !== 'off' && c !== 'off' && v !== 'off';
    return { integrity, cameraEff, visionEff, gate };
  }

  const MEET = [undefined, 'off', 'staff', 'on', 'observe', 'garbage'];
  const CAMERA = [undefined, 'off', 'staff', 'on', 'garbage'];
  const VISION = [undefined, '', 'off', 'staff', 'on', ' On ', 'garbage'];
  for (const meet of MEET) {
    for (const camera of CAMERA) {
      for (const vision of VISION) {
        for (const booking of [PLAIN, STAFF]) {
          const m = model(meet, camera, vision, booking.staffTrial);
          it(`meet=${String(meet)} camera=${String(camera)} vision=${JSON.stringify(vision)} ${booking.staffTrial ? 'staff' : 'ordinary'}`, async () => {
            setEnv({ meet, camera, vision });
            const app = router();
            const bound = await bindNew(app, booking.id);
            expect(bound.status).toBe(m.integrity === 'off' ? 404 : 200);
            if (bound.status === 200) {
              expect(Object.prototype.hasOwnProperty.call(bound.body, 'presence')).toBe(m.cameraEff);
              expect(Object.prototype.hasOwnProperty.call(bound.body, 'scene')).toBe(m.visionEff);
              if (m.visionEff) expect(bound.body.scene).toEqual({ second_person: false });
            }
            const note = await post(app, '/v1/scene/note', noteBody({ booking_id: booking.id }));
            const look = await post(app, '/v1/scene/look', lookBody({ session_id: booking.sessionId }));
            if (!m.gate) {
              expect(note.status).toBe(404);
              expect(look.status).toBe(404);
              expect(note.body).toEqual({ error: 'not_found' });
            } else if (!m.visionEff) {
              expect(note.status).toBe(404);
              expect(look.status).toBe(200);
              expect(look.body).toEqual({ asked: false, why: 'off' });
            } else {
              expect(note.status).toBe(200);
              expect(note.body).toEqual({ relayed: true });
              expect(look.body).toEqual({ asked: true });
            }
            expect(packets().length).toBe(m.visionEff ? 1 : 0);
            expect(fetchCalls.length).toBe(m.visionEff ? 1 : 0);
            // alerts are closed words, never the value; a bad R1_LEXY_VISION is alerted whenever it is read
            const text = JSON.stringify(allLogs());
            expect(text).not.toContain('garbage');
            const alerts = log.error.mock.calls.filter((c) => (c[0] as Row).error_category === 'r1_lexy_vision_invalid');
            if (vision !== 'garbage') expect(alerts).toEqual([]);
            else if (meetOf(meet) !== 'off' && cameraOf(camera) !== 'off') expect(alerts.length).toBeGreaterThan(0);
          });
        }
      }
    }
  }

  it('S1: scene.second_person follows R1_LEXY_SECOND_PERSON where vision is effective (garbage = false plus one closed alert)', async () => {
    for (const [second, expected] of [[undefined, false], ['off', false], ['on', true], [' ON ', true], ['staff', false], ['garbage', false]] as const) {
      setEnv({ meet: 'on', camera: 'on', vision: 'on', second });
      log.error.mockClear();
      const res = await bindNew(router(), PLAIN.id);
      expect(res.body.scene, String(second)).toEqual({ second_person: expected });
      // the scene block is exactly {second_person: <bool>}
      expect(Object.keys(res.body.scene)).toEqual(['second_person']);
      const alerts = log.error.mock.calls.filter((c) => (c[0] as Row).error_category === 'r1_lexy_second_person_invalid');
      expect(alerts.length > 0).toBe(second === 'staff' || second === 'garbage');
    }
  });

  it('the switches are read per request: flipping R1_LEXY_VISION takes effect on the next call with no new router', async () => {
    const app = router();
    await bindNew(app, PLAIN.id);
    expect((await post(app, '/v1/scene/note', noteBody())).status).toBe(200);
    env.R1_LEXY_VISION = 'off';
    expect((await post(app, '/v1/scene/note', noteBody({ seq: 2 }))).status).toBe(404);
    expect((await post(app, '/v1/scene/look', lookBody())).status).toBe(404);
    const rebind = await request(app).post('/v1/bind').set(BEARER).send({ booking_id: PLAIN.id, epoch: 1 });
    expect(rebind.body).not.toHaveProperty('scene');
    env.R1_LEXY_VISION = 'on';
    expect((await post(app, '/v1/scene/note', noteBody({ seq: 3 }))).status).toBe(200);
  });
});

// ── 2. switched off = byte-for-byte as before ────────────────────────────────────────────────────

describe('2. switched off, nothing changes', () => {
  const OFF_VALUES: Array<string | undefined> = [undefined, '', '  ', 'off', 'OFF', 'garbage', 'true'];

  it('the bind answer with vision off (every way) is byte-identical to the vision-on answer without its last key `scene`', async () => {
    for (const booking of [PLAIN, STAFF]) {
      setEnv({ meet: 'on', camera: 'on', vision: 'on', second: 'on', compliments: 'on' });
      const app = router();
      await bindNew(app, booking.id);
      const rebind = () => request(app).post('/v1/bind').set(BEARER).send({ booking_id: booking.id, epoch: 1 });
      const on = await rebind();
      expect(Object.keys(on.body).at(-1)).toBe('scene');
      const { scene: _scene, ...rest } = on.body as Record<string, unknown>;
      const reference = JSON.stringify(rest);
      for (const vision of OFF_VALUES) {
        for (const extra of [{}, { second: 'on', compliments: 'on' }, { second: 'garbage', compliments: 'garbage' }]) {
          setEnv({ meet: 'on', camera: 'on', vision, ...extra });
          const off = await rebind();
          expect(off.status).toBe(200);
          expect(off.text, `${String(vision)} ${JSON.stringify(extra)}`).toBe(reference);
        }
      }
      // staff = ordinary bookings off
      if (!booking.staffTrial) {
        setEnv({ meet: 'on', camera: 'on', vision: 'staff', second: 'on', compliments: 'on' });
        expect((await rebind()).text).toBe(reference);
      }
    }
  });

  it('the presence packet is byte-identical whatever the vision switches say', async () => {
    const texts: string[] = [];
    for (const values of [{}, { vision: 'on' }, { vision: 'on', second: 'on', compliments: 'on' }, { vision: 'staff' }, { vision: 'garbage' }]) {
      setEnv({ meet: 'on', camera: 'on', ...values });
      sent = [];
      const app = router({ relay: newRelay() });
      fake.bindings.delete(PLAIN.id);
      const bound = await bindNew(app, PLAIN.id);
      expect(bound.body.epoch).toBe(1);
      const res = await request(app).post('/v1/presence').set(BEARER)
        .send({ booking_id: PLAIN.id, epoch: 1, seq: 1, face: 'absent', faces: 0, video: 'on', why: 'ok', absent_ms: 1400 });
      expect(res.body).toEqual({ relayed: true });
      expect(sent).toHaveLength(1);
      expect(sent[0]!.options.topic).toBe('r1presence');
      texts.push(sent[0]!.text);
    }
    expect(new Set(texts).size).toBe(1);
    expect(Object.keys(JSON.parse(texts[0]!))).not.toContain('scene');
  });

  it('vision off: no watcher call, no scene table, no relay on r1scene, no shared database client, for a whole bound call', async () => {
    for (const vision of OFF_VALUES) {
      setEnv({ meet: 'on', camera: 'on', vision, second: 'on', compliments: 'on' });
      const app = router();
      await bindNew(app, PLAIN.id);
      await request(app).post('/v1/presence').set(BEARER)
        .send({ booking_id: PLAIN.id, epoch: 1, seq: 1, face: 'present', faces: 1, video: 'on', why: 'ok', absent_ms: 0 });
      for (const [p, body] of [['/v1/scene/note', noteBody()], ['/v1/scene/look', lookBody()], ['/v1/scene/keep', keepBody()],
        ['/v1/scene/still-url', urlBody()], ['/v1/scene/still-done', doneBody()]] as const) {
        expect((await post(app, p, body)).status).toBe(404);
      }
    }
    expect(fetchCalls).toEqual([]);
    expect(sdb.calls).toEqual([]);
    expect(packets()).toEqual([]);
    expect(objects.countCalls('presignPut')).toBe(0);
    expect(db.touched).toEqual([]);
  });
});

// ── 3. the gate and the bearers ──────────────────────────────────────────────────────────────────

describe('3. every /scene/* route: 404 before authentication, then the right bearer', () => {
  const ROUTES: Array<[string, () => Record<string, unknown>, 'watcher' | 'worker']> = [
    ['/v1/scene/note', () => noteBody(), 'watcher'],
    ['/v1/scene/look', () => lookBody(), 'worker'],
    ['/v1/scene/keep', () => keepBody(), 'worker'],
    ['/v1/scene/still-url', () => urlBody(), 'watcher'],
    ['/v1/scene/still-done', () => doneBody(), 'watcher'],
  ];
  const HEADERS: Array<Record<string, string>> = [{}, { Authorization: 'Bearer nope' }, BEARER, WORKER_BEARER];

  it.each<[string, Switches]>([
    ['vision unset', { meet: 'on', camera: 'on' }],
    ['vision blank', { meet: 'on', camera: 'on', vision: ' ' }],
    ['vision off', { meet: 'on', camera: 'on', vision: 'off' }],
    ['vision garbage', { meet: 'on', camera: 'on', vision: 'garbage' }],
    ['camera unset', { meet: 'on', vision: 'on' }],
    ['camera off', { meet: 'on', camera: 'off', vision: 'on' }],
    ['camera garbage', { meet: 'on', camera: 'garbage', vision: 'on' }],
    ['meet off', { meet: 'off', camera: 'on', vision: 'on' }],
  ])('%s: 404 for every route, bearer and body, having read nothing', async (_name, values) => {
    setEnv(values);
    const app = router();
    for (const [path, body] of ROUTES) {
      for (const headers of HEADERS) {
        for (const payload of [body(), { junk: true }, []]) {
          const res = await request(app).post(path).set(headers).send(payload as object);
          expect(res.status, `${path} ${JSON.stringify(headers)}`).toBe(404);
          expect(res.body).toEqual({ error: 'not_found' });
          expect(res.headers['cache-control']).toBe('no-store');
        }
      }
    }
    // with no secret configured at all, still 404 (not 503)
    setEnv({ ...values, secret: '' });
    vi.stubEnv('WORKER_CONTEXT_SECRET', '');
    for (const [path] of ROUTES) expect((await request(router()).post(path).send({})).status).toBe(404);
    expect(fake.calls).toEqual([]);
    expect(sdb.calls).toEqual([]);
    expect(objects.calls).toEqual([]);
    expect(fetchCalls).toEqual([]);
    expect(rooms.listParticipants).not.toHaveBeenCalled();
    expect(db.touched).toEqual([]);
  });

  it('watcher routes refuse a missing, malformed or wrong bearer, and the worker bearer, with 401 and read nothing', async () => {
    const app = router();
    await bindNew(app, PLAIN.id);
    fake.calls.length = 0;
    for (const [path, body, who] of ROUTES) {
      if (who !== 'watcher') continue;
      for (const headers of [{}, WORKER_BEARER, { Authorization: SECRET }, { Authorization: `bearer ${SECRET}` }, { Authorization: `Bearer ${'z'.repeat(48)}` },
        { Authorization: `Basic ${SECRET}` }, { 'X-Worker-Token': SECRET }]) {
        const res = await request(app).post(path).set(headers).send(body());
        expect(res.status, `${path} ${JSON.stringify(headers)}`).toBe(401);
        expect(res.text).toBe('');
      }
    }
    expect(fake.calls).toEqual([]);
    expect(sdb.calls).toEqual([]);
    expect(objects.calls).toEqual([]);
    expect(packets()).toEqual([]);
  });

  it('worker routes refuse a missing (401), wrong or watcher bearer (403), and read nothing', async () => {
    const app = router();
    await bindNew(app, PLAIN.id);
    fake.calls.length = 0;
    for (const [path, body, who] of ROUTES) {
      if (who !== 'worker') continue;
      expect((await request(app).post(path).send(body())).status).toBe(401);
      for (const headers of [BEARER, { Authorization: `Bearer ${'z'.repeat(48)}` }, { Authorization: `Bearer ${WORKER}x` }, { Authorization: `Basic ${WORKER}` }]) {
        const res = await request(app).post(path).set(headers).send(body());
        expect(res.status, `${path} ${JSON.stringify(headers)}`).toBe(403);
      }
    }
    expect(fake.calls).toEqual([]);
    expect(sdb.calls).toEqual([]);
    expect(fetchCalls).toEqual([]);
  });

  it('authentication comes before the body: a junk body without a bearer is 401, not 400', async () => {
    const app = router();
    for (const [path] of ROUTES) expect((await request(app).post(path).send({ junk: 1 })).status).toBe(401);
  });

  it('an unconfigured bearer fails closed (watcher 503, worker 503), never open', async () => {
    setEnv({ meet: 'on', camera: 'on', vision: 'on', secret: 'a'.repeat(31) });
    vi.stubEnv('WORKER_CONTEXT_SECRET', 'b'.repeat(31));
    const app = router();
    expect((await request(app).post('/v1/scene/note').set({ Authorization: `Bearer ${'a'.repeat(31)}` }).send(noteBody())).status).toBe(503);
    expect((await request(app).post('/v1/scene/look').set({ Authorization: `Bearer ${'b'.repeat(31)}` }).send(lookBody())).status).toBe(503);
  });
});

// ── 4. POST /scene/note ──────────────────────────────────────────────────────────────────────────

describe('4. POST /scene/note: the strict body (S2)', () => {
  async function bound(): Promise<express.Express> {
    const app = router();
    expect((await bindNew(app, PLAIN.id)).status).toBe(200);
    return app;
  }
  const without = (key: string) => { const n: Record<string, unknown> = { ...NOTE }; delete n[key]; return n; };

  const REFUSED: Array<[string, Record<string, unknown>, string]> = [
    ['booking_id upper case', { booking_id: PLAIN.id.toUpperCase() }, 'booking_id'],
    ['booking_id not a uuid', { booking_id: '../../etc/passwd' }, 'booking_id'],
    ['booking_id number', { booking_id: 1 }, 'booking_id'],
    ['epoch 0', { epoch: 0 }, 'epoch'],
    ['epoch above 1e6', { epoch: 1_000_001 }, 'epoch'],
    ['epoch fraction', { epoch: 1.5 }, 'epoch'],
    ['epoch string', { epoch: '1' }, 'epoch'],
    ['seq 0', { seq: 0 }, 'seq'],
    ['seq above 2e9', { seq: 2_000_000_001 }, 'seq'],
    ['seq string', { seq: '1' }, 'seq'],
    ['note_id traversal', { note_id: '../1-1' }, 'note_id'],
    ['note_id with a path', { note_id: '1-1/../../x' }, 'note_id'],
    ['note_id with .jpg', { note_id: '1-1.jpg' }, 'note_id'],
    ['note_id 7 digits', { note_id: '1234567-1' }, 'note_id'],
    ['note_id trailing newline', { note_id: '1-1\n' }, 'note_id'],
    ['note_id number', { note_id: 11 }, 'note_id'],
    ['reason unknown', { reason: 'idle' }, 'reason'],
    ['reason upper case', { reason: 'FIRST' }, 'reason'],
    ['reason question (a look reason)', { reason: 'question' }, 'reason'],
    ['age_ms negative', { age_ms: -1 }, 'age_ms'],
    ['age_ms above 60000', { age_ms: 60_001 }, 'age_ms'],
    ['age_ms fraction', { age_ms: 1.5 }, 'age_ms'],
    ['age_ms string', { age_ms: '10' }, 'age_ms'],
    ['machine upper case', { machine: 'E784079B449483' }, 'machine'],
    ['machine 33 characters', { machine: 'a'.repeat(33) }, 'machine'],
    ['machine traversal', { machine: '../x' }, 'machine'],
    ['machine empty', { machine: '' }, 'machine'],
    ['look_id upper case', { look_id: 'LK1' }, 'look_id'],
    ['look_id 17 characters', { look_id: 'a'.repeat(17) }, 'look_id'],
    ['look_id null', { look_id: null }, 'look_id'],
    ['look_id with a dash', { look_id: 'lk-1' }, 'look_id'],
    ['failed unknown', { note: undefined, failed: 'crashed' }, 'failed'],
    ['failed number', { note: undefined, failed: 1 }, 'failed'],
    ['an unknown key', { colour: 'blue' }, 'colour'],
    ['a name', { name: 'Jane Doe' }, 'name'],
    ['a free-text field', { text: 'the candidate wears a blue shirt' }, 'text'],
  ];
  it.each(REFUSED)('%s is 400 naming the field, nothing relayed', async (_name, over, field) => {
    const app = await bound();
    const res = await post(app, '/v1/scene/note', noteBody(over));
    expect(res.status).toBe(400);
    expect(res.body).toEqual({ error: 'invalid_request', field });
    expect(packets()).toEqual([]);
  });

  it.each(['booking_id', 'epoch', 'seq', 'note_id', 'reason', 'age_ms', 'machine'])('a missing %s is 400', async (key) => {
    const app = await bound();
    const body = noteBody();
    delete body[key];
    const res = await post(app, '/v1/scene/note', body);
    expect(res.status).toBe(400);
    expect(res.body.field).toBe(key);
  });

  it('exactly one of note and failed: both, or neither, is 400', async () => {
    const app = await bound();
    for (const body of [noteBody({ failed: 'timeout' }), noteBody({ note: undefined })]) {
      const res = await post(app, '/v1/scene/note', body);
      expect(res.status).toBe(400);
      expect(res.body.error).toBe('invalid_request');
    }
    expect(packets()).toEqual([]);
  });

  it('every failed word is accepted and relayed as posted, with no note', async () => {
    const app = await bound();
    const words = ['timeout', 'refused', 'bad_note', 'forbidden', 'no_frame', 'no_face', 'budget', 'error'];
    for (const [i, failed] of words.entries()) {
      const res = await post(app, '/v1/scene/note', noteBody({ seq: i + 1, note: undefined, failed }));
      expect(res.body, failed).toEqual({ relayed: true });
    }
    expect(packets().map((p) => p.failed)).toEqual(words);
    for (const p of packets()) expect(p).not.toHaveProperty('note');
  });

  it('every closed value of every NOTE field is accepted and relayed unchanged; every reason too', async () => {
    const app = await bound();
    let seq = 0;
    for (const [field, values] of Object.entries(SPEC.enums)) {
      for (const value of values) {
        const note = { ...NOTE, [field]: value };
        seq += 1;
        const res = await post(app, '/v1/scene/note', noteBody({ seq, note }));
        expect(res.status, `${field}=${value}`).toBe(200);
        expect(packets().at(-1)!.note).toEqual(note);
      }
    }
    for (const reason of ['first', 'periodic', 'change', 'look', 'second_person']) {
      seq += 1;
      expect((await post(app, '/v1/scene/note', noteBody({ seq, reason }))).status).toBe(200);
    }
  });

  it('a NOTE value outside its closed set, of the wrong type, or in another case is 400 field note, for every field', async () => {
    const app = await bound();
    for (const field of Object.keys(SPEC.enums)) {
      for (const bad of ['x', 'YES', ' yes', 1, 2, null, true, [], {}, '']) {
        if (SPEC.enums[field]!.includes(bad as string)) continue;
        const res = await post(app, '/v1/scene/note', noteBody({ note: { ...NOTE, [field]: bad } }));
        expect(res.status, `${field}=${JSON.stringify(bad)}`).toBe(400);
        expect(res.body).toEqual({ error: 'invalid_request', field: 'note' });
      }
    }
    // faces as a number (the watcher's int) is refused: every NOTE value is a string
    expect((await post(app, '/v1/scene/note', noteBody({ note: { ...NOTE, faces: 1 } }))).status).toBe(400);
    expect(packets()).toEqual([]);
  });

  it('the NOTE has exactly 15 keys: one missing, or one more (even a plausible one), is 400', async () => {
    const app = await bound();
    for (const key of Object.keys(NOTE)) {
      const res = await post(app, '/v1/scene/note', noteBody({ note: without(key) }));
      expect(res.status, `without ${key}`).toBe(400);
    }
    for (const extra of [{ skin: 'light' }, { age: '30' }, { gender: 'male' }, { description: 'a blue shirt' }, { name: 'Jane' }]) {
      const res = await post(app, '/v1/scene/note', noteBody({ note: { ...NOTE, ...extra } }));
      expect(res.status, JSON.stringify(extra)).toBe(400);
      expect(res.body.error).toBe('invalid_request');
    }
    expect(Object.keys(NOTE)).toHaveLength(15);
    for (const bad of ['note text', ['a'], 42, null]) expect((await post(app, '/v1/scene/note', noteBody({ note: bad }))).status).toBe(400);
    expect(packets()).toEqual([]);
  });

  it('the lists: sorted, distinct, closed words; accessories never empty; objects may be empty', async () => {
    const app = await bound();
    const ok: Array<Record<string, unknown>> = [
      { objects: [] }, { objects: ['phone'] }, { objects: [...SPEC.lists.objects!].sort() },
      { accessories: ['none'] }, { accessories: ['unsure'] }, { accessories: [...SPEC.lists.accessories!].sort() },
    ];
    let seq = 0;
    for (const over of ok) {
      seq += 1;
      const res = await post(app, '/v1/scene/note', noteBody({ seq, note: { ...NOTE, ...over } }));
      expect(res.status, JSON.stringify(over)).toBe(200);
    }
    const bad: Array<Record<string, unknown>> = [
      { accessories: [] }, { objects: ['phone', 'headphones_or_earbuds'] }, { objects: ['phone', 'phone'] }, { accessories: ['watch', 'ring'] },
      { accessories: ['watch', 'watch'] }, { objects: ['laptop'] }, { accessories: ['crown'] }, { objects: 'phone' }, { accessories: 'watch' },
      { objects: [1] }, { objects: null }, { accessories: null }, { objects: ['Phone'] }, { accessories: ['earrings', 'necklace', 'none', 'ring', 'unsure', 'watch', 'watch'] },
    ];
    for (const over of bad) {
      const res = await post(app, '/v1/scene/note', noteBody({ note: { ...NOTE, ...over } }));
      expect(res.status, JSON.stringify(over)).toBe(400);
      expect(res.body).toEqual({ error: 'invalid_request', field: 'note' });
    }
  });

  it('second_person only beside a note with other_people yes, confidence high and faces 2 or 3+', async () => {
    setEnv({ meet: 'on', camera: 'on', vision: 'on', second: 'on' });
    const app = await bound();
    let seq = 0;
    for (const faces of ['2', '3+']) {
      seq += 1;
      const res = await post(app, '/v1/scene/note', noteBody({ seq, reason: 'second_person', note: { ...TWO, faces }, second_person: '1-3' }));
      expect(res.status, faces).toBe(200);
      expect(packets().at(-1)!.second_person).toBe('1-3');
    }
    const refused: Array<Record<string, unknown>> = [
      { note: { ...TWO, other_people: 'no' }, second_person: '1-3' },
      { note: { ...TWO, other_people: 'unsure' }, second_person: '1-3' },
      { note: { ...TWO, confidence: 'low' }, second_person: '1-3' },
      { note: { ...TWO, faces: '1' }, second_person: '1-3' },
      { note: { ...TWO, faces: '0' }, second_person: '1-3' },
      { note: undefined, failed: 'timeout', second_person: '1-3' },
    ];
    for (const over of refused) {
      const res = await post(app, '/v1/scene/note', noteBody(over));
      expect(res.status, JSON.stringify(over)).toBe(400);
      expect(res.body.error).toBe('invalid_request');
    }
    for (const bad of [true, false, 1, null, '', 'x', '../1-1', '1-1234567']) {
      const res = await post(app, '/v1/scene/note', noteBody({ note: { ...TWO }, second_person: bad }));
      expect(res.status, JSON.stringify(bad)).toBe(400);
    }
    expect(packets()).toHaveLength(2);
  });

  it('a body that is not an object, or carries __proto__, is 400; the 64 kB parser stands', async () => {
    const app = await bound();
    for (const raw of ['[]', 'null', '"x"', '{}', `{"booking_id":"${PLAIN.id}","epoch":1,"__proto__":{"x":1}}`]) {
      const res = await request(app).post('/v1/scene/note').set(BEARER).set('Content-Type', 'application/json').send(raw);
      expect(res.status, raw).toBe(400);
    }
    const huge = await post(app, '/v1/scene/note', noteBody({ pad: 'x'.repeat(70_000) }));
    expect(huge.status).toBe(413);
    expect(packets()).toEqual([]);
  });
});

describe('4b. POST /scene/note: the booking, the fence, the packet (S3)', () => {
  it('an unknown booking, a booking with no bot, or one past its call is 404 (final for the socket), nothing relayed', async () => {
    const app = router();
    await bindNew(app, PLAIN.id);
    expect((await post(app, '/v1/scene/note', noteBody({ booking_id: '7f000000-0000-4000-8000-00000000ffff' }))).status).toBe(404);
    for (const status of ['completed', 'cancelled', 'failed', 'no_show', 'ended']) {
      fake.bookings.set(PLAIN.id, { ...PLAIN, status } as unknown as Booking);
      expect((await post(app, '/v1/scene/note', noteBody())).status, status).toBe(404);
    }
    fake.bookings.set(PLAIN.id, { ...PLAIN, recallBotId: null } as unknown as Booking);
    expect((await post(app, '/v1/scene/note', noteBody())).status).toBe(404);
    expect(packets()).toEqual([]);
  });

  it('the fence: no lease, another epoch or another bot is 409 stale_epoch; no session yet is 409 no_session; nothing relayed', async () => {
    const app = router();
    expect((await post(app, '/v1/scene/note', noteBody())).body).toEqual({ error: 'stale_epoch' });
    await bindNew(app, PLAIN.id);
    await bindNew(app, PLAIN.id); // epoch 2
    expect((await post(app, '/v1/scene/note', noteBody({ epoch: 1 }))).body).toEqual({ error: 'stale_epoch' });
    expect((await post(app, '/v1/scene/note', noteBody({ epoch: 3 }))).body).toEqual({ error: 'stale_epoch' });
    fake.bindings.set(PLAIN.id, { epoch: 2, recallBotId: '7f000000-0000-4000-8000-00000000dead' });
    expect((await post(app, '/v1/scene/note', noteBody({ epoch: 2 }))).body).toEqual({ error: 'stale_epoch' });
    const early = liveBooking({ id: '7f000000-0000-4000-8000-00000000e001', sessionId: null });
    fake.bookings.set(early.id, early);
    await bindNew(app, early.id);
    const held = await post(app, '/v1/scene/note', noteBody({ booking_id: early.id }));
    expect(held.status).toBe(409);
    expect(held.body).toEqual({ error: 'no_session' });
    expect(packets()).toEqual([]);
    expect(rooms.listParticipants).not.toHaveBeenCalled();
  });

  it('the packet: the S3 key set and values, the NOTE unchanged, no id of the booking, session, room or candidate', async () => {
    const app = router();
    await bindNew(app, PLAIN.id);
    expect((await post(app, '/v1/scene/note', noteBody({ seq: 7, note_id: '1-12', reason: 'look', age_ms: 60_000, look_id: 'abc123' }))).body).toEqual({ relayed: true });
    const [p] = packets();
    expect(Object.keys(p!).slice(0, 8)).toEqual(['v', 'kind', 'epoch', 'seq', 'note_id', 'reason', 'age_ms', 'machine']);
    expect(p).toEqual({ v: 1, kind: 'scene', epoch: 1, seq: 7, note_id: '1-12', reason: 'look', age_ms: 60_000, machine: MACHINE, look_id: 'abc123', note: { ...NOTE } });
    expect(Object.keys(p!.note as Row).sort()).toEqual(Object.keys(NOTE).sort());
    const text = sent.map((s) => s.text).join('');
    for (const id of [PLAIN.id, PLAIN.sessionId!, PLAIN.roundId!, PLAIN.recallBotId!, roomNameForSession(PLAIN.sessionId!), 'meet-bridge-cand']) {
      expect(text).not.toContain(id);
    }
    // no look id, no second person, no compliments key when not posted / switched off
    await post(app, '/v1/scene/note', noteBody({ seq: 8 }));
    expect(Object.keys(packets()[1]!)).toEqual(['v', 'kind', 'epoch', 'seq', 'note_id', 'reason', 'age_ms', 'machine', 'note']);
  });

  it('compliments: true is in every packet only while R1_LEXY_COMPLIMENTS is on; otherwise the key is absent', async () => {
    const app = router();
    await bindNew(app, PLAIN.id);
    const cases: Array<[string | undefined, boolean]> = [[undefined, false], ['', false], ['off', false], ['on', true], [' On ', true], ['staff', false], ['garbage', false], ['true', false]];
    let seq = 0;
    for (const [value, on] of cases) {
      if (value === undefined) delete env.R1_LEXY_COMPLIMENTS; else env.R1_LEXY_COMPLIMENTS = value;
      for (const over of [{}, { note: undefined, failed: 'no_face' }]) {
        seq += 1;
        await post(app, '/v1/scene/note', noteBody({ seq, ...over }));
        const p = packets().at(-1)!;
        if (on) expect(p.compliments, String(value)).toBe(true);
        else expect(Object.prototype.hasOwnProperty.call(p, 'compliments'), String(value)).toBe(false);
      }
    }
    expect(log.error.mock.calls.some((c) => (c[0] as Row).error_category === 'r1_lexy_compliments_invalid')).toBe(true);
  });

  it('second_person is kept only while R1_LEXY_SECOND_PERSON is on; off, unset or invalid strips it and the rest is unchanged', async () => {
    const app = router();
    await bindNew(app, PLAIN.id);
    let seq = 0;
    const texts: Record<string, string> = {};
    for (const value of [undefined, 'off', 'garbage', 'staff', 'on']) {
      if (value === undefined) delete env.R1_LEXY_SECOND_PERSON; else env.R1_LEXY_SECOND_PERSON = value;
      seq += 1;
      const res = await post(app, '/v1/scene/note', noteBody({ seq: 1, reason: 'second_person', note: { ...TWO }, second_person: '1-4' }));
      expect(res.status).toBe(200);
      texts[String(value)] = sent.at(-1)!.text;
    }
    expect(seq).toBe(5);
    expect(JSON.parse(texts.on!).second_person).toBe('1-4');
    for (const off of ['undefined', 'off', 'garbage', 'staff']) {
      expect(JSON.parse(texts[off]!)).not.toHaveProperty('second_person');
      const { second_person: _sp, ...rest } = JSON.parse(texts.on!) as Row;
      expect(texts[off]).toBe(JSON.stringify(rest));
    }
  });

  it('every relay outcome but relayed is 200 relayed:false; the post is never stored; a hanging send is bounded', async () => {
    const app = router();
    await bindNew(app, PLAIN.id);
    participants = [{ identity: 'meet-bridge-cand', kind: 0 }];
    expect((await post(app, '/v1/scene/note', noteBody())).body).toEqual({ relayed: false });
    participants = [];
    clock += 10_000;
    expect((await post(app, '/v1/scene/note', noteBody({ seq: 2 }))).body).toEqual({ relayed: false });
    participants = [{ identity: AGENT, kind: 4 }];
    clock += 10_000;
    rooms.sendData.mockRejectedValueOnce(new Error('livekit down'));
    expect((await post(app, '/v1/scene/note', noteBody({ seq: 3 }))).body).toEqual({ relayed: false });
    rooms.listParticipants.mockRejectedValueOnce(new Error('room gone'));
    clock += 10_000;
    expect((await post(app, '/v1/scene/note', noteBody({ seq: 4 }))).body).toEqual({ relayed: false });
    const hanging = createR1LexyPresenceRelay({
      now: () => clock, endpoint: () => ENDPOINT, timeoutMs: 40,
      rooms: () => ({ listParticipants: async () => [{ identity: AGENT, kind: 4 }], sendData: () => new Promise(() => undefined) }) as unknown as R1LexyPresenceRoomClient,
    });
    const app2 = router({ relay: hanging });
    await bindNew(app2, STAFF.id);
    const started = Date.now();
    expect((await post(app2, '/v1/scene/note', noteBody({ booking_id: STAFF.id }))).body).toEqual({ relayed: false });
    expect(Date.now() - started).toBeLessThan(10_000);
    const unconfigured = createR1LexyPresenceRelay({ now: () => clock, endpoint: () => ({ url: '', apiKey: '', apiSecret: '' }) as unknown as LiveKitEndpoint, rooms: () => rooms as unknown as R1LexyPresenceRoomClient });
    expect((await post(router({ relay: unconfigured }), '/v1/scene/note', noteBody({ seq: 5 }))).body).toEqual({ relayed: false });
    expect(sdb.calls).toEqual([]);
    expect(db.touched).toEqual([]);
  });
});

// ── 5. the relay ─────────────────────────────────────────────────────────────────────────────────

describe('5. the relay: agent identity only, topic r1scene, never a broadcast', () => {
  it('one reliable packet on r1scene addressed to the agent identities only (never the candidate, never an empty list)', async () => {
    participants = [
      { identity: 'meet-bridge-cand', kind: 0 }, { identity: 'staff-observer', kind: 0 }, { identity: AGENT, kind: 4 },
      { identity: 'agent-second', kind: 'AGENT' }, { identity: 'egress-1', kind: 1 }, { identity: '', kind: 4 },
    ];
    const app = router();
    await bindNew(app, PLAIN.id);
    await post(app, '/v1/scene/note', noteBody());
    expect(rooms.sendData).toHaveBeenCalledTimes(1);
    const call = rooms.sendData.mock.calls[0]!;
    expect(call[0]).toBe(roomNameForSession(PLAIN.sessionId!));
    expect(call[2]).toBe(0); // DataPacket_Kind.RELIABLE
    expect(call[3]).toEqual({ topic: 'r1scene', destinationIdentities: [AGENT, 'agent-second'] });
    for (const c of rooms.sendData.mock.calls) {
      const options = c[3] as Sent['options'];
      expect(Array.isArray(options.destinationIdentities) && options.destinationIdentities.length > 0).toBe(true);
    }
  });

  it('agents are cached per booking, epoch and room for 5 s; a new epoch re-reads; a left agent is not addressed after the cache', async () => {
    const app = router();
    await bindNew(app, PLAIN.id);
    await post(app, '/v1/scene/note', noteBody({ seq: 1 }));
    await post(app, '/v1/scene/note', noteBody({ seq: 2 }));
    expect(rooms.listParticipants).toHaveBeenCalledTimes(1);
    // the agent leaves; within 5 s the cached identity is still used
    participants = [{ identity: 'meet-bridge-cand', kind: 0 }];
    clock += 4_999;
    await post(app, '/v1/scene/note', noteBody({ seq: 3 }));
    expect(rooms.listParticipants).toHaveBeenCalledTimes(1);
    clock += 1;
    const after = await post(app, '/v1/scene/note', noteBody({ seq: 4 }));
    expect(rooms.listParticipants).toHaveBeenCalledTimes(2);
    expect(after.body).toEqual({ relayed: false });
    expect(sent).toHaveLength(3);
    // a new socket epoch (a new lease) reads the room again
    participants = [{ identity: 'agent-new', kind: 4 }];
    await bindNew(app, PLAIN.id);
    await post(app, '/v1/scene/note', noteBody({ epoch: 2, seq: 1, note_id: '2-1' }));
    expect(rooms.listParticipants).toHaveBeenCalledTimes(3);
    expect(sent.at(-1)!.options.destinationIdentities).toEqual(['agent-new']);
  });

  it('a replaced session (same booking, same epoch, new room) never reaches the old agent', async () => {
    const app = router();
    await bindNew(app, PLAIN.id);
    await post(app, '/v1/scene/note', noteBody({ seq: 1 }));
    const newSession = '7f000000-0000-4000-8000-00000000a0ff';
    fake.bookings.set(PLAIN.id, { ...PLAIN, sessionId: newSession } as Booking);
    participants = [{ identity: 'agent-other-room', kind: 4 }];
    await post(app, '/v1/scene/note', noteBody({ seq: 2 }));
    expect(rooms.listParticipants).toHaveBeenCalledTimes(2);
    expect(sent.at(-1)!.room).toBe(roomNameForSession(newSession));
    expect(sent.at(-1)!.options.destinationIdentities).toEqual(['agent-other-room']);
  });

  it('two API machines each relay on their own (each its own cache), and both packets are the same bytes', async () => {
    const a = router({ relay: newRelay() });
    const b = router({ relay: newRelay() });
    await bindNew(a, PLAIN.id);
    expect((await post(a, '/v1/scene/note', noteBody())).body).toEqual({ relayed: true });
    expect((await post(b, '/v1/scene/note', noteBody())).body).toEqual({ relayed: true });
    expect(rooms.listParticipants).toHaveBeenCalledTimes(2);
    expect(sent).toHaveLength(2);
    expect(sent[0]!.text).toBe(sent[1]!.text);
  });

  it('presence and scene packets keep their own topics and their own counts', async () => {
    const app = router();
    await bindNew(app, PLAIN.id);
    await request(app).post('/v1/presence').set(BEARER)
      .send({ booking_id: PLAIN.id, epoch: 1, seq: 1, face: 'present', faces: 1, video: 'on', why: 'ok', absent_ms: 0 });
    await post(app, '/v1/scene/note', noteBody());
    expect(sent.map((s) => s.options.topic)).toEqual(['r1presence', 'r1scene']);
    expect(relay.counts.relayed).toBe(1);
    expect(relay.sceneCounts.relayed).toBe(1);
  });

  it('the largest possible packet stays small (well under a LiveKit data packet)', async () => {
    setEnv({ meet: 'on', camera: 'on', vision: 'on', second: 'on', compliments: 'on' });
    const app = router();
    await bindNew(app, PLAIN.id);
    const big = {
      faces: '3+', main_face_visible: 'unsure', glasses: 'unsure', facial_hair: 'moustache', top_colour: 'multicoloured', top_type: 'sweater_or_hoodie',
      background_kind: 'virtual_or_blurred', lighting: 'backlit', other_people: 'yes', smiling: 'unsure', hair: 'not_visible', overall_look: 'smart_casual',
      confidence: 'high', objects: [...SPEC.lists.objects!].sort(), accessories: [...SPEC.lists.accessories!].sort(),
    };
    await post(app, '/v1/scene/note', noteBody({ seq: 2_000_000_000, note_id: '999999-999999', reason: 'second_person', age_ms: 60_000,
      machine: 'z'.repeat(32), look_id: 'a'.repeat(16), note: big, second_person: '999999-999999' }));
    expect(sent).toHaveLength(1);
    expect(new TextEncoder().encode(sent[0]!.text).byteLength).toBeLessThan(1_024);
  });
});

// ── 6. look and keep ─────────────────────────────────────────────────────────────────────────────

describe('6. POST /scene/look and /scene/keep (S4, S5)', () => {
  async function bound(app = router(), booking: Booking = PLAIN) {
    expect((await bindNew(app, booking.id)).status).toBe(200);
    return app;
  }

  it('look forwards {booking_id, epoch, look_id} to /v1/scene/look on exactly that machine, with the watcher bearer', async () => {
    const app = await bound();
    const res = await post(app, '/v1/scene/look', lookBody({ epoch: 7, look_id: 'q9' }));
    expect(res.status).toBe(200);
    expect(res.body).toEqual({ asked: true });
    expect(fetchCalls).toHaveLength(1);
    const [call] = fetchCalls;
    expect(call!.url).toBe(`${WATCH_URL}/v1/scene/look`);
    expect(call!.method).toBe('POST');
    expect(call!.redirect).toBe('manual');
    expect(call!.body).toEqual({ booking_id: PLAIN.id, epoch: 7, look_id: 'q9' });
    expect(Object.keys(call!.body as Row)).toEqual(['booking_id', 'epoch', 'look_id']);
    expect(call!.headers.authorization).toBe(`Bearer ${WATCH_SECRET}`);
    expect(call!.headers['fly-force-instance-id']).toBe(MACHINE);
    // the reason and the session never leave the API
    expect(JSON.stringify(call!.body)).not.toContain(PLAIN.sessionId!);
  });

  it('keep forwards {booking_id, epoch, note_id} to /v1/scene/keep', async () => {
    const app = await bound();
    expect((await post(app, '/v1/scene/keep', keepBody({ epoch: 3, note_id: '3-14' }))).body).toEqual({ asked: true });
    expect(fetchCalls[0]!.url).toBe(`${WATCH_URL}/v1/scene/keep`);
    expect(fetchCalls[0]!.body).toEqual({ booking_id: PLAIN.id, epoch: 3, note_id: '3-14' });
    expect(fetchCalls[0]!.headers['fly-force-instance-id']).toBe(MACHINE);
  });

  it('the machine header is ALWAYS sent: with no list set, and with a list that names the machine', async () => {
    for (const machines of [undefined, '', MACHINE, `aaaaaa1,${MACHINE}`]) {
      setEnv({ meet: 'on', camera: 'on', vision: 'on', machines });
      fetchCalls = [];
      const app = await bound();
      expect((await post(app, '/v1/scene/look', lookBody())).body).toEqual({ asked: true });
      expect(fetchCalls[0]!.headers['fly-force-instance-id'], String(machines)).toBe(MACHINE);
    }
  });

  it('stale_machine: a machine the helper refuses (too short, or not in a set list) sends nothing, and the cap slot is given back', async () => {
    const app = await bound();
    for (const machine of ['local', 'a', 'abcde']) {
      const res = await post(app, '/v1/scene/look', lookBody({ machine }));
      expect(res.status, machine).toBe(200);
      expect(res.body).toEqual({ asked: false, why: 'stale_machine' });
    }
    env.R1_WATCH_MACHINE_IDS = 'aaaaaa1,bbbbbb2';
    for (let i = 0; i < 25; i += 1) {
      expect((await post(app, '/v1/scene/look', lookBody())).body).toEqual({ asked: false, why: 'stale_machine' });
      expect((await post(app, '/v1/scene/keep', keepBody())).body).toEqual({ asked: false, why: 'stale_machine' });
    }
    expect(fetchCalls).toEqual([]);
    // none of those used a slot: 20 looks still go through
    env.R1_WATCH_MACHINE_IDS = `aaaaaa1,${MACHINE}`;
    for (let i = 0; i < 20; i += 1) expect((await post(app, '/v1/scene/look', lookBody())).body).toEqual({ asked: true });
    expect((await post(app, '/v1/scene/look', lookBody())).body).toEqual({ asked: false, why: 'capped' });
  });

  it('a body machine outside ^[a-z0-9]{1,32}$ is 400, not stale_machine', async () => {
    const app = await bound();
    for (const machine of ['', 'A1B2C3D4', 'a'.repeat(33), '../x', 'mach ine', 7]) {
      for (const [path, body] of [['/v1/scene/look', lookBody({ machine })], ['/v1/scene/keep', keepBody({ machine })]] as const) {
        const res = await post(app, path, body);
        expect(res.status, `${path} ${JSON.stringify(machine)}`).toBe(400);
        expect(res.body).toEqual({ error: 'invalid_request', field: 'machine' });
      }
    }
  });

  it.each<[string, () => Promise<Awaited<ReturnType<R1WatchFetch>>>, Row, Row]>([
    ['200 queued:true', json(200, { queued: true }), { asked: true }, { asked: true }],
    ['404 (no socket here)', json(404, { error: 'not_found' }), { asked: false, why: 'not_here' }, { asked: false, why: 'not_here' }],
    ['200 queued:false why no_face', json(200, { queued: false, why: 'no_face' }), { asked: false, why: 'no_face' }, { asked: false, why: 'unreachable' }],
    ['200 queued:false why capped', json(200, { queued: false, why: 'capped' }), { asked: false, why: 'capped' }, { asked: false, why: 'capped' }],
    ['200 queued:false why off', json(200, { queued: false, why: 'off' }), { asked: false, why: 'off' }, { asked: false, why: 'off' }],
    ['200 queued:false why gone', json(200, { queued: false, why: 'gone' }), { asked: false, why: 'unreachable' }, { asked: false, why: 'gone' }],
    ['200 a word outside the closed set', json(200, { queued: false, why: 'exploded' }), { asked: false, why: 'unreachable' }, { asked: false, why: 'unreachable' }],
    ['200 queued as a string', json(200, { queued: 'true' }), { asked: false, why: 'unreachable' }, { asked: false, why: 'unreachable' }],
    ['200 not JSON', json(200, '<html>oops</html>'), { asked: false, why: 'unreachable' }, { asked: false, why: 'unreachable' }],
    ['200 empty', json(200, ''), { asked: false, why: 'unreachable' }, { asked: false, why: 'unreachable' }],
    ['200 an array', json(200, [{ queued: true }]), { asked: false, why: 'unreachable' }, { asked: false, why: 'unreachable' }],
    ['200 over 64 kB', json(200, { queued: true, pad: 'x'.repeat(70_000) }), { asked: false, why: 'unreachable' }, { asked: false, why: 'unreachable' }],
    ['302 redirect', json(302, ''), { asked: false, why: 'unreachable' }, { asked: false, why: 'unreachable' }],
    ['401', json(401, ''), { asked: false, why: 'unreachable' }, { asked: false, why: 'unreachable' }],
    ['409', json(409, { error: 'stale_epoch' }), { asked: false, why: 'unreachable' }, { asked: false, why: 'unreachable' }],
    ['500', json(500, ''), { asked: false, why: 'unreachable' }, { asked: false, why: 'unreachable' }],
    ['202 queued:true', json(202, { queued: true }), { asked: false, why: 'unreachable' }, { asked: false, why: 'unreachable' }],
    ['a network failure', async () => { throw new TypeError('fetch failed'); }, { asked: false, why: 'unreachable' }, { asked: false, why: 'unreachable' }],
  ])('the watcher answers %s: look %j, keep %j, always HTTP 200 with exactly {asked, why?}', async (_name, reply, lookAnswer, keepAnswer) => {
    fetchReply = reply;
    const app = await bound();
    const look = await post(app, '/v1/scene/look', lookBody());
    const keep = await post(app, '/v1/scene/keep', keepBody());
    expect(look.status).toBe(200);
    expect(keep.status).toBe(200);
    expect(look.body).toEqual(lookAnswer);
    expect(keep.body).toEqual(keepAnswer);
    expect(look.headers['cache-control']).toBe('no-store');
  });

  it('a watcher that never answers is unreachable within the cap (client timeout honoured)', async () => {
    fetchReply = () => new Promise(() => undefined);
    const slow: R1WatchFetch = (url, init) => new Promise((_resolve, reject) => {
      fetchCalls.push({ url, method: init.method, headers: { ...init.headers }, body: JSON.parse(init.body ?? 'null'), redirect: init.redirect });
      init.signal.addEventListener('abort', () => reject(new DOMException('aborted', 'AbortError')));
    });
    const server = express();
    server.use('/v1', express.json(), createR1IntegrityInternalRouter({
      store: fake.store, push: vi.fn() as never, participantEvents: async () => [], env, now: () => clock, log: log as never,
      recordingConfig: () => config(), objectStore: () => objects, jobs: createFakeJobs(fake).store, pin: async () => undefined,
      presenceRelay: relay, sceneStore: createR1IntegritySceneStore(sdb as never),
      watchScene: createR1WatchSceneClient({ env: () => env, fetch: slow, timeoutMs: 60 }),
    }));
    await bindNew(server, PLAIN.id);
    const started = Date.now();
    expect((await post(server, '/v1/scene/look', lookBody())).body).toEqual({ asked: false, why: 'unreachable' });
    expect(Date.now() - started).toBeLessThan(10_000);
  });

  it('the production client (no test seam) caps a call at 1.5 s and always sends the machine header', async () => {
    const calls: Array<{ url: string; headers: Record<string, string> }> = [];
    vi.stubGlobal('fetch', (url: string, init: RequestInit) => new Promise((_resolve, reject) => {
      calls.push({ url, headers: { ...(init.headers as Record<string, string>) } });
      init.signal!.addEventListener('abort', () => reject(new DOMException('aborted', 'AbortError')));
    }));
    const app = await bound(router({ watch: 'default' }));
    const started = Date.now();
    const res = await post(app, '/v1/scene/look', lookBody());
    const elapsed = Date.now() - started;
    expect(res.body).toEqual({ asked: false, why: 'unreachable' });
    expect(elapsed).toBeGreaterThanOrEqual(1_400);
    expect(elapsed).toBeLessThan(10_000);
    expect(calls).toHaveLength(1);
    expect(calls[0]!.url).toBe(`${WATCH_URL}/v1/scene/look`);
    expect(calls[0]!.headers['fly-force-instance-id']).toBe(MACHINE);
  }, 10_000);

  it('unconfigured watcher settings (no URL, a short secret, a bad machine list) answer unreachable and send nothing', async () => {
    const app = await bound();
    for (const arrange of [
      () => { delete env.R1_WATCH_URL; },
      () => { env.R1_WATCH_URL = 'http://watch.example.test'; },
      () => { env.R1_WATCH_INBOUND_SECRET = 'short'; },
      () => { env.R1_WATCH_MACHINE_IDS = 'NOT VALID'; },
    ]) {
      setEnv({ meet: 'on', camera: 'on', vision: 'on' });
      arrange();
      expect((await post(app, '/v1/scene/look', lookBody())).body).toEqual({ asked: false, why: 'unreachable' });
      expect((await post(app, '/v1/scene/keep', keepBody())).body).toEqual({ asked: false, why: 'unreachable' });
    }
    expect(fetchCalls).toEqual([]);
    // and none of those used a cap slot
    setEnv({ meet: 'on', camera: 'on', vision: 'on' });
    for (let i = 0; i < 20; i += 1) expect((await post(app, '/v1/scene/look', lookBody())).body).toEqual({ asked: true });
  });

  it('resolution: no booking for the session, two bookings, not live, not bound, another bot, or no vision is off, and nothing is sent', async () => {
    const app = await bound();
    await bound(app, STAFF);
    const offCases: Array<[string, () => void, Record<string, unknown>]> = [
      ['unknown session', () => undefined, { session_id: '7f000000-0000-4000-8000-0000000000ee' }],
      ['two bookings hold the session', () => { sdb.extraBookings = [{ id: '7f000000-0000-4000-8000-00000000c001', session_id: PLAIN.sessionId! }]; }, {}],
      ['not live', () => { fake.bookings.set(PLAIN.id, { ...PLAIN, status: 'completed' } as unknown as Booking); }, {}],
      ['no bot', () => { fake.bookings.set(PLAIN.id, { ...PLAIN, recallBotId: null } as unknown as Booking); }, {}],
      ['no lease', () => { fake.bindings.delete(PLAIN.id); }, {}],
      ['a lease of another bot', () => { fake.bindings.set(PLAIN.id, { epoch: 1, recallBotId: '7f000000-0000-4000-8000-00000000dead' }); }, {}],
      ['vision staff, ordinary booking', () => { env.R1_LEXY_VISION = 'staff'; }, {}],
      ['camera staff, ordinary booking', () => { env.R1_LEXY_CAMERA_TRUTH = 'staff'; }, {}],
      ['integrity staff, ordinary booking', () => { env.R1_MEET_INTEGRITY = 'staff'; }, {}],
    ];
    for (const [name, arrange, over] of offCases) {
      const saved = { bookings: new Map(fake.bookings), bindings: new Map(fake.bindings), env: { ...env } };
      arrange();
      for (const [path, body] of [['/v1/scene/look', lookBody(over)], ['/v1/scene/keep', keepBody(over)]] as const) {
        const res = await post(app, path, body);
        expect(res.status, name).toBe(200);
        expect(res.body, `${name} ${path}`).toEqual({ asked: false, why: 'off' });
      }
      for (const [k, v] of saved.bookings) fake.bookings.set(k, v);
      for (const [k, v] of saved.bindings) fake.bindings.set(k, v);
      for (const k of Object.keys(env)) delete env[k];
      Object.assign(env, saved.env);
      sdb.extraBookings = [];
    }
    expect(fetchCalls).toEqual([]);
    // the staff trial still works under every "staff" value
    for (const key of ['R1_LEXY_VISION', 'R1_LEXY_CAMERA_TRUTH', 'R1_MEET_INTEGRITY']) {
      env[key] = 'staff';
      expect((await post(app, '/v1/scene/look', lookBody({ session_id: STAFF.sessionId }))).body, key).toEqual({ asked: true });
    }
  });

  it('a store failure resolving the session is 503 service_unavailable (never 500), with one closed log', async () => {
    const app = await bound();
    sdb.failReads = true;
    const res = await post(app, '/v1/scene/look', lookBody());
    expect(res.status).toBe(503);
    expect(res.body).toEqual({ error: 'service_unavailable' });
    expect(log.error).toHaveBeenCalledWith(expect.objectContaining({ error_category: 'r1_integrity_route_error' }));
    expect(fetchCalls).toEqual([]);
  });

  it('strict bodies: every bad field is 400 naming it, nothing sent', async () => {
    const app = await bound();
    const lookRefused: Array<[Record<string, unknown>, string]> = [
      [{ session_id: 'x' }, 'session_id'], [{ session_id: PLAIN.sessionId!.toUpperCase() }, 'session_id'], [{ epoch: 0 }, 'epoch'],
      [{ epoch: '1' }, 'epoch'], [{ look_id: '' }, 'look_id'], [{ look_id: 'a'.repeat(17) }, 'look_id'], [{ look_id: 'A' }, 'look_id'],
      [{ look_id: '../x' }, 'look_id'], [{ reason: 'compliments' }, 'reason'], [{ reason: 'first' }, 'reason'], [{ reason: null }, 'reason'],
      [{ booking_id: PLAIN.id }, 'booking_id'], [{ note_id: '1-1' }, 'note_id'],
    ];
    for (const [over, field] of lookRefused) {
      const res = await post(app, '/v1/scene/look', lookBody(over));
      expect(res.status, JSON.stringify(over)).toBe(400);
      expect(res.body).toEqual({ error: 'invalid_request', field });
    }
    for (const key of ['session_id', 'epoch', 'machine', 'look_id', 'reason']) {
      const body = lookBody();
      delete body[key];
      expect((await post(app, '/v1/scene/look', body)).body).toEqual({ error: 'invalid_request', field: key });
    }
    const keepRefused: Array<[Record<string, unknown>, string]> = [
      [{ note_id: '../1-1' }, 'note_id'], [{ note_id: '1' }, 'note_id'], [{ note_id: 11 }, 'note_id'], [{ look_id: 'lk1' }, 'look_id'],
      [{ reason: 'question' }, 'reason'], [{ epoch: 1_000_001 }, 'epoch'],
    ];
    for (const [over, field] of keepRefused) {
      expect((await post(app, '/v1/scene/keep', keepBody(over))).body, JSON.stringify(over)).toEqual({ error: 'invalid_request', field });
    }
    for (const reason of ['question', 'compliment']) expect((await post(app, '/v1/scene/look', lookBody({ reason }))).body).toEqual({ asked: true });
    expect(fetchCalls).toHaveLength(2);
  });

  it('the look cap: 20 per session in any rolling 60 s; the 21st is capped and nothing is sent; sessions are separate', async () => {
    const app = await bound();
    await bound(app, STAFF);
    for (let i = 0; i < 20; i += 1) {
      clock += 1_000;
      expect((await post(app, '/v1/scene/look', lookBody())).body, String(i)).toEqual({ asked: true });
    }
    expect((await post(app, '/v1/scene/look', lookBody())).body).toEqual({ asked: false, why: 'capped' });
    expect(fetchCalls).toHaveLength(20);
    // another session is not affected
    expect((await post(app, '/v1/scene/look', lookBody({ session_id: STAFF.sessionId }))).body).toEqual({ asked: true });
    // the first look was at T0+1 s: at T0+61 s it has left the window, one slot frees
    clock = T0 + 60_999;
    expect((await post(app, '/v1/scene/look', lookBody())).body).toEqual({ asked: false, why: 'capped' });
    clock = T0 + 61_000;
    expect((await post(app, '/v1/scene/look', lookBody())).body).toEqual({ asked: true });
    expect((await post(app, '/v1/scene/look', lookBody())).body).toEqual({ asked: false, why: 'capped' });
    // keeps have their own cap
    expect((await post(app, '/v1/scene/keep', keepBody())).body).toEqual({ asked: true });
  });

  it('a look the watcher could not take (unreachable, not_here) still used its slot; one never sent did not', async () => {
    const app = await bound();
    fetchReply = json(404, '');
    for (let i = 0; i < 20; i += 1) expect((await post(app, '/v1/scene/look', lookBody())).body).toEqual({ asked: false, why: 'not_here' });
    fetchReply = json(200, { queued: true });
    expect((await post(app, '/v1/scene/look', lookBody())).body).toEqual({ asked: false, why: 'capped' });
  });

  it('the keep cap: 60 per session (not per minute); the 61st is capped; per API machine and reset on restart', async () => {
    const app = await bound();
    for (let i = 1; i <= 60; i += 1) {
      clock += 120_000;
      expect((await post(app, '/v1/scene/keep', keepBody({ note_id: `1-${i}` }))).body, String(i)).toEqual({ asked: true });
    }
    clock += 3_600_000;
    expect((await post(app, '/v1/scene/keep', keepBody({ note_id: '1-61' }))).body).toEqual({ asked: false, why: 'capped' });
    expect(fetchCalls).toHaveLength(60);
    // a second API machine (or a restarted one) counts from zero
    const other = await bound(router());
    expect((await post(other, '/v1/scene/keep', keepBody({ note_id: '1-61' }))).body).toEqual({ asked: true });
  });

  it('epoch is forwarded as given (the watcher judges it); a stale one is the watcher\'s 404, not_here', async () => {
    const app = await bound();
    fetchReply = async () => ({ status: (fetchCalls.at(-1)!.body as Row).epoch === 1 ? 200 : 404, body: null, text: async () => JSON.stringify({ queued: true }) });
    expect((await post(app, '/v1/scene/look', lookBody({ epoch: 1 }))).body).toEqual({ asked: true });
    expect((await post(app, '/v1/scene/look', lookBody({ epoch: 5 }))).body).toEqual({ asked: false, why: 'not_here' });
    expect(fetchCalls.map((c) => (c.body as Row).epoch)).toEqual([1, 5]);
  });
});

// ── 7. the kept frames and the kept note ─────────────────────────────────────────────────────────

describe('7. POST /scene/still-url and /scene/still-done (S6)', () => {
  async function bound(app = router(), booking: Booking = PLAIN) {
    expect((await bindNew(app, booking.id)).status).toBe(200);
    return app;
  }

  it('an ORDINARY candidate\'s frame may be stored while vision is on (no capture permission), under the recording prefix', async () => {
    const app = await bound();
    const bind = await request(app).post('/v1/bind').set(BEARER).send({ booking_id: PLAIN.id, epoch: 1 });
    expect(bind.body.capture).toBe(false);
    const res = await post(app, '/v1/scene/still-url', urlBody({ note_id: '1-12', bytes: 4321 }));
    expect(res.status).toBe(200);
    expect(Object.keys(res.body)).toEqual(['put_url', 'headers']);
    expect(res.body.headers).toEqual({ 'content-type': 'image/jpeg' });
    expect(res.headers['cache-control']).toBe('no-store');
    const parsed = parseMemoryUrl(res.body.put_url)!;
    expect(parsed.op).toBe('put');
    expect(parsed.key).toBe(`r1/${PLAIN.roundId}/${PLAIN.sessionId}/integrity/scene-1-12.jpg`);
    expect(parsed.key).toBe(frameKey(PLAIN, '1-12'));
    expect(parsed.contentType).toBe('image/jpeg');
    expect(parsed.expiresAtSec).toBe(Math.floor(clock / 1000) + 300);
  });

  it('vision staff: an ordinary candidate gets 404 on both still routes, nothing signed or read; a staff trial is served', async () => {
    setEnv({ meet: 'on', camera: 'on', vision: 'staff' });
    const app = await bound();
    await bound(app, STAFF);
    expect((await post(app, '/v1/scene/still-url', urlBody())).status).toBe(404);
    objects.putObject(frameKey(PLAIN, '1-1'), jpeg(100));
    expect((await post(app, '/v1/scene/still-done', doneBody())).status).toBe(404);
    expect(objects.countCalls('head')).toBe(0);
    expect(sdb.notes).toEqual([]);
    expect((await post(app, '/v1/scene/still-url', urlBody({ booking_id: STAFF.id }))).status).toBe(200);
    expect(objects.callsOf('presignPut').map((c) => c.key)).toEqual([frameKey(STAFF, '1-1')]);
  });

  it('strict bodies on both routes; ids that try path traversal are 400 before anything is read', async () => {
    const app = await bound();
    const urlRefused: Array<[Record<string, unknown>, string]> = [
      [{ note_id: '../../x' }, 'note_id'], [{ note_id: '1-1/../../../y' }, 'note_id'], [{ note_id: '1-1.jpg' }, 'note_id'], [{ note_id: '%2e%2e' }, 'note_id'],
      [{ bytes: 0 }, 'bytes'], [{ bytes: 307_201 }, 'bytes'], [{ bytes: 1.5 }, 'bytes'], [{ bytes: '5' }, 'bytes'], [{ sha256: 'A'.repeat(64) }, 'sha256'],
      [{ sha256: 'a'.repeat(63) }, 'sha256'], [{ booking_id: 'x' }, 'booking_id'], [{ epoch: 0 }, 'epoch'], [{ key: 'r1/x' }, 'key'], [{ content_type: 'text/html' }, 'content_type'],
    ];
    for (const [over, field] of urlRefused) {
      expect((await post(app, '/v1/scene/still-url', urlBody(over))).body, JSON.stringify(over)).toEqual({ error: 'invalid_request', field });
    }
    const doneRefused: Array<[Record<string, unknown>, string]> = [
      [{ note_id: '../1-1' }, 'note_id'], [{ reason: 'question' }, 'reason'], [{ note: { ...NOTE, glasses: 'maybe' } }, 'note'],
      [{ note: { ...NOTE, accessories: [] } }, 'note'], [{ model: '' }, 'model'], [{ model: 'm'.repeat(65) }, 'model'], [{ model: 'deep seek' }, 'model'],
      [{ model: 'módel' }, 'model'], [{ model: 'a\nb' }, 'model'], [{ latency_ms: 60_001 }, 'latency_ms'], [{ latency_ms: -1 }, 'latency_ms'],
      [{ tokens_in: 100_001 }, 'tokens_in'], [{ tokens_out: 10_001 }, 'tokens_out'], [{ tokens_out: 1.5 }, 'tokens_out'],
      [{ frame_bytes: 5 }, 'frame_bytes'], [{ bytes: 5 }, 'bytes'], [{ frame_key: 'r1/x' }, 'frame_key'], [{ failed: 'timeout' }, 'failed'],
      [{ text: 'blue shirt' }, 'text'],
    ];
    for (const [over, field] of doneRefused) {
      expect((await post(app, '/v1/scene/still-done', doneBody(over))).body, JSON.stringify(over)).toEqual({ error: 'invalid_request', field });
    }
    for (const key of ['booking_id', 'epoch', 'note_id', 'reason', 'note', 'model', 'latency_ms', 'tokens_in', 'tokens_out']) {
      const body = doneBody();
      delete body[key];
      expect((await post(app, '/v1/scene/still-done', body)).body).toEqual({ error: 'invalid_request', field: key });
    }
    expect(objects.calls).toEqual([]);
    expect(sdb.notes).toEqual([]);
  });

  it('the booking, the fence and the attempt: unknown 404, stale epoch 409, no session or round 409 no_session', async () => {
    const app = router();
    expect((await post(app, '/v1/scene/still-url', urlBody())).body).toEqual({ error: 'stale_epoch' });
    expect((await post(app, '/v1/scene/still-done', doneBody())).body).toEqual({ error: 'stale_epoch' });
    expect((await post(app, '/v1/scene/still-url', urlBody({ booking_id: '7f000000-0000-4000-8000-00000000ffff' }))).status).toBe(404);
    await bindNew(app, PLAIN.id);
    expect((await post(app, '/v1/scene/still-url', urlBody({ epoch: 2 }))).body).toEqual({ error: 'stale_epoch' });
    for (const [i, over] of [{ sessionId: null }, { roundId: null }].entries()) {
      const early = liveBooking({ id: `7f000000-0000-4000-8000-00000000e10${i}`, ...over });
      fake.bookings.set(early.id, early);
      await bindNew(app, early.id);
      expect((await post(app, '/v1/scene/still-url', urlBody({ booking_id: early.id }))).body).toEqual({ error: 'no_session' });
      expect((await post(app, '/v1/scene/still-done', doneBody({ booking_id: early.id }))).body).toEqual({ error: 'no_session' });
    }
    expect(objects.countCalls('presignPut')).toBe(0);
  });

  it('the recording row: none 409 no_recording; deleted or delete requested 409 erased; another bucket, prefix or no storage 503', async () => {
    const app = await bound();
    const cases: Array<[() => void, number, string]> = [
      [() => fake.recordings.delete(PLAIN.sessionId!), 409, 'no_recording'],
      [() => fake.recordings.set(PLAIN.sessionId!, { status: 'deleted', deleteRequested: false, bucket: BUCKET, prefix: prefixOf(PLAIN) }), 409, 'erased'],
      [() => fake.recordings.set(PLAIN.sessionId!, { status: 'ready', deleteRequested: true, bucket: BUCKET, prefix: prefixOf(PLAIN) }), 409, 'erased'],
      [() => fake.recordings.set(PLAIN.sessionId!, { status: 'ready', deleteRequested: false, bucket: 'other', prefix: prefixOf(PLAIN) }), 503, 'storage_unavailable'],
      [() => fake.recordings.set(PLAIN.sessionId!, { status: 'ready', deleteRequested: false, bucket: BUCKET, prefix: prefixOf(STAFF) }), 503, 'storage_unavailable'],
      [() => { config = () => ({ enabled: false, status: 'disabled' }) as unknown as R1RecordingConfig; }, 503, 'storage_unavailable'],
    ];
    for (const [arrange, status, error] of cases) {
      fake.recordings.set(PLAIN.sessionId!, { status: 'ready', deleteRequested: false, bucket: BUCKET, prefix: prefixOf(PLAIN) });
      config = () => ENABLED;
      arrange();
      const res = await post(app, '/v1/scene/still-url', urlBody());
      expect(res.status, error).toBe(status);
      expect(res.body).toEqual({ error });
    }
    expect(objects.countCalls('presignPut')).toBe(0);
  });

  it('the cap: 60 distinct notes per booking and epoch; the 61st is 409 cap_reached; a known one may ask again; a new epoch starts again', async () => {
    const app = await bound();
    for (let i = 1; i <= 60; i += 1) expect((await post(app, '/v1/scene/still-url', urlBody({ note_id: `1-${i}` }))).status, String(i)).toBe(200);
    const over = await post(app, '/v1/scene/still-url', urlBody({ note_id: '1-61' }));
    expect(over.status).toBe(409);
    expect(over.body).toEqual({ error: 'cap_reached' });
    expect((await post(app, '/v1/scene/still-url', urlBody({ note_id: '1-60' }))).status).toBe(200);
    // other bookings are counted apart
    await bound(app, STAFF);
    expect((await post(app, '/v1/scene/still-url', urlBody({ booking_id: STAFF.id, note_id: '1-61' }))).status).toBe(200);
    await bindNew(app, PLAIN.id);
    expect((await post(app, '/v1/scene/still-url', urlBody({ epoch: 2, note_id: '2-1' }))).status).toBe(200);
    expect((await post(app, '/v1/scene/still-url', urlBody({ epoch: 1, note_id: '1-62' }))).body).toEqual({ error: 'stale_epoch' });
    expect(objects.countCalls('presignPut')).toBe(63);
  });

  it('a presign failure is 503 storage_unavailable with a closed log; the URL is never logged', async () => {
    const app = await bound();
    objects.failNext('presignPut', 'unavailable');
    const res = await post(app, '/v1/scene/still-url', urlBody());
    expect(res.status).toBe(503);
    expect(res.body).toEqual({ error: 'storage_unavailable' });
    const ok = await post(app, '/v1/scene/still-url', urlBody());
    expect(JSON.stringify(allLogs())).not.toContain(ok.body.put_url);
    expect(JSON.stringify(allLogs())).not.toContain('memory.invalid');
  });

  it('still-done: a good frame writes ONE row with the 12 columns of 0221, frame_bytes from the stored object (not the body)', async () => {
    const app = await bound();
    await post(app, '/v1/scene/still-url', urlBody({ bytes: 100 })); // declared 100 bytes, uploads 4321
    objects.putObject(frameKey(PLAIN, '1-1'), jpeg(4321), 'image/jpeg');
    const res = await post(app, '/v1/scene/still-done', doneBody({ note: { ...TWO }, reason: 'second_person' }));
    expect(res.status).toBe(200);
    expect(res.body).toEqual({ ok: true });
    expect(sdb.notes).toHaveLength(1);
    const row = sdb.notes[0]!;
    const { id: _id, ...columns } = row;
    expect(Object.keys(columns).sort()).toEqual([...SCENE_COLUMNS].sort());
    expect(columns).toEqual({
      session_id: PLAIN.sessionId, round_id: PLAIN.roundId, note_id: '1-1', epoch: 1, reason: 'second_person', note: { ...TWO },
      frame_key: frameKey(PLAIN, '1-1'), frame_bytes: 4321, model: 'deepseek-vl2', latency_ms: 1800, tokens_in: 900, tokens_out: 60,
    });
    expect(objects.has(frameKey(PLAIN, '1-1'))).toBe(true);
    const upsert = sdb.calls.find((c) => c.method === 'upsert')!;
    expect(upsert.args[1]).toEqual({ onConflict: 'session_id,note_id', ignoreDuplicates: true });
    expect(sdb.calls.some((c) => ['update', 'delete', 'insert'].includes(c.method))).toBe(false);
  });

  it('still-done: frame_bytes is the stored object\'s size at both bounds (1 byte is refused as not a JPEG; 3 and 307200 are stored)', async () => {
    const app = await bound();
    for (const [i, size] of [3, 307_200].entries()) {
      const id = `1-${i + 1}`;
      objects.putObject(frameKey(PLAIN, id), jpeg(size).slice(0, size));
      expect((await post(app, '/v1/scene/still-done', doneBody({ note_id: id }))).body).toEqual({ ok: true });
    }
    expect(sdb.notes.map((n) => n.frame_bytes)).toEqual([3, 307_200]);
  });

  it('still-done twice (a retry) is 200 both times and stores one row', async () => {
    const app = await bound();
    objects.putObject(frameKey(PLAIN, '1-1'), jpeg(500));
    expect((await post(app, '/v1/scene/still-done', doneBody())).body).toEqual({ ok: true });
    expect((await post(app, '/v1/scene/still-done', doneBody({ model: 'other', latency_ms: 1 }))).body).toEqual({ ok: true });
    expect(sdb.notes).toHaveLength(1);
    expect(sdb.notes[0]!.model).toBe('deepseek-vl2');
  });

  it('still-done: a missing frame is 400 and nothing is stored or removed', async () => {
    const app = await bound();
    const res = await post(app, '/v1/scene/still-done', doneBody({ note_id: '1-77' }));
    expect(res.status).toBe(400);
    expect(res.body.error).toBe('invalid_request');
    expect(objects.countCalls('remove')).toBe(0);
    expect(sdb.notes).toEqual([]);
    expect(sdb.calls.filter((c) => c.method === 'upsert')).toEqual([]);
  });

  it.each<[string, Uint8Array]>([
    ['not a JPEG (PNG magic)', new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a])],
    ['empty', new Uint8Array(0)],
    ['two marker bytes only', new Uint8Array([0xff, 0xd8])],
    ['over 307200 bytes', jpeg(307_201)],
    ['text', new TextEncoder().encode('<script>alert(1)</script>')],
  ])('still-done: a bad frame (%s) is removed, answered 400, and no row is written', async (_name, data) => {
    const app = await bound();
    objects.putObject(frameKey(PLAIN, '1-1'), data);
    const res = await post(app, '/v1/scene/still-done', doneBody());
    expect(res.status).toBe(400);
    expect(res.body.error).toBe('invalid_request');
    expect(objects.has(frameKey(PLAIN, '1-1'))).toBe(false);
    expect(sdb.notes).toEqual([]);
  });

  it('still-done after an erase (the recording row, or the database guard) is 409 erased, the frame is removed, nothing stored', async () => {
    const app = await bound();
    for (const [arrange, label] of [
      [() => fake.recordings.set(PLAIN.sessionId!, { status: 'deleted', deleteRequested: false, bucket: BUCKET, prefix: prefixOf(PLAIN) }), 'tombstone'],
      [() => fake.recordings.set(PLAIN.sessionId!, { status: 'ready', deleteRequested: true, bucket: BUCKET, prefix: prefixOf(PLAIN) }), 'requested'],
      [() => { sdb.erased.add(PLAIN.sessionId!); }, 'database guard'],
    ] as Array<[() => void, string]>) {
      fake.recordings.set(PLAIN.sessionId!, { status: 'ready', deleteRequested: false, bucket: BUCKET, prefix: prefixOf(PLAIN) });
      sdb.erased.clear();
      objects.putObject(frameKey(PLAIN, '1-1'), jpeg(500));
      arrange();
      const res = await post(app, '/v1/scene/still-done', doneBody());
      expect(res.status, label).toBe(409);
      expect(res.body).toEqual({ error: 'erased' });
      expect(objects.has(frameKey(PLAIN, '1-1')), label).toBe(false);
    }
    expect(sdb.notes).toEqual([]);
  });

  it('still-done: a (session, round) that is not an attempt (foreign-key miss) is 409 no_session, never 500', async () => {
    const app = await bound();
    sdb.attempts.clear();
    objects.putObject(frameKey(PLAIN, '1-1'), jpeg(500));
    const res = await post(app, '/v1/scene/still-done', doneBody());
    expect(res.status).toBe(409);
    expect(res.body).toEqual({ error: 'no_session' });
  });

  it('0221 not applied yet (the table is missing): still-done is 503 with one closed log, never 500; every other route still works', async () => {
    sdb.missingTable = true;
    const app = await bound();
    objects.putObject(frameKey(PLAIN, '1-1'), jpeg(500));
    const res = await post(app, '/v1/scene/still-done', doneBody());
    expect(res.status).toBe(503);
    expect(res.body).toEqual({ error: 'service_unavailable' });
    const errors = log.error.mock.calls.map((c) => c[0] as Row);
    expect(errors).toEqual([{ error_category: 'r1_integrity_route_error', error_type: expect.stringMatching(/^[a-z0-9_]+$/) }]);
    expect(JSON.stringify(errors)).not.toMatch(/schema cache|scene_notes|PGRST/);
    // the relay, the look and the still URL do not need the table
    expect((await post(app, '/v1/scene/note', noteBody())).body).toEqual({ relayed: true });
    expect((await post(app, '/v1/scene/look', lookBody())).body).toEqual({ asked: true });
    expect((await post(app, '/v1/scene/still-url', urlBody({ note_id: '1-2' }))).status).toBe(200);
  });

  it('a database that throws or times out on the insert is 503, never 500', async () => {
    objects.putObject(frameKey(PLAIN, '1-1'), jpeg(500));
    const broken = { from: () => ({ upsert: () => ({ select: () => Promise.reject(new TypeError('fetch failed')) }) }) };
    const server = express();
    server.use('/v1', express.json(), createR1IntegrityInternalRouter({
      store: fake.store, push: vi.fn() as never, participantEvents: async () => [], env, now: () => clock, log: log as never,
      recordingConfig: () => config(), objectStore: () => objects, jobs: createFakeJobs(fake).store, pin: async () => undefined,
      presenceRelay: relay, sceneStore: createR1IntegritySceneStore(broken as never), watchScene: createR1WatchSceneClient({ env: () => env, fetch: fakeFetch }),
    }));
    await bindNew(server, PLAIN.id);
    const res = await post(server, '/v1/scene/still-done', doneBody());
    expect(res.status).toBe(503);
    expect(res.body).toEqual({ error: 'service_unavailable' });
  });

  it('the erase routine purges every scene frame with the recording (the keys are under the prefix)', async () => {
    const { purgePrefix } = await import('../lib/r1/recording/erase.js');
    for (const id of ['1-1', '1-2', '999999-999999']) objects.putObject(frameKey(PLAIN, id), jpeg(10));
    objects.putObject(frameKey(STAFF, '1-1'), jpeg(10));
    const result = await purgePrefix(objects, prefixOf(PLAIN));
    expect(result.objects).toBe(3);
    expect(objects.objectKeys()).toEqual([frameKey(STAFF, '1-1')]);
  });
});

// ── 8. privacy ───────────────────────────────────────────────────────────────────────────────────

describe('8. privacy', () => {
  it('a full call with every route, failure and refusal logs closed words only: no id, note value, key, URL, token or secret', async () => {
    setEnv({ meet: 'on', camera: 'on', vision: 'on', second: 'garbage', compliments: 'garbage' });
    const app = router();
    await bindNew(app, PLAIN.id);
    const big = { ...TWO, top_colour: 'multicoloured', top_type: 'kurta_or_tunic', background_kind: 'virtual_or_blurred' };
    for (let seq = 1; seq <= 13; seq += 1) await post(app, '/v1/scene/note', noteBody({ seq, note: big, look_id: 'zq7look' }));
    participants = [];
    clock += 10_000;
    for (let seq = 1; seq <= 13; seq += 1) await post(app, '/v1/scene/note', noteBody({ seq, note: big }));
    await post(app, '/v1/scene/note', noteBody({ note: { ...big, glasses: 'zz_secret_word' } }));
    fetchReply = json(404, '');
    await post(app, '/v1/scene/look', lookBody({ look_id: 'zq7look' }));
    await post(app, '/v1/scene/keep', keepBody({ note_id: '1-9' }));
    await post(app, '/v1/scene/look', lookBody({ machine: 'local' }));
    objects.failNext('presignPut', 'unavailable');
    await post(app, '/v1/scene/still-url', urlBody());
    const ok = await post(app, '/v1/scene/still-url', urlBody({ note_id: '1-2' }));
    objects.putObject(frameKey(PLAIN, '1-2'), jpeg(10));
    sdb.missingTable = true;
    await post(app, '/v1/scene/still-done', doneBody({ note_id: '1-2', note: big }));
    sdb.missingTable = false;
    sdb.erased.add(PLAIN.sessionId!);
    objects.failNext('remove', 'unavailable');
    await post(app, '/v1/scene/still-done', doneBody({ note_id: '1-2', note: big }));
    const entries = allLogs();
    expect(entries.length).toBeGreaterThan(0);
    for (const entry of entries) {
      expect(Object.keys(entry).every((k) => k === 'error_category' || k === 'error_type'), JSON.stringify(entry)).toBe(true);
      for (const value of Object.values(entry)) expect(String(value)).toMatch(/^[a-z][a-z0-9_]{0,63}$/);
    }
    const text = JSON.stringify(entries);
    for (const secret of [PLAIN.id, PLAIN.sessionId!, PLAIN.roundId!, PLAIN.recallBotId!, MACHINE, 'zq7look', '1-9', 'multicoloured', 'kurta_or_tunic',
      'virtual_or_blurred', 'zz_secret_word', 'scene-1', 'memory.invalid', 'x-mem', ok.body.put_url, SECRET, WORKER, WATCH_SECRET, WATCH_URL, 'garbage', AGENT]) {
      expect(text).not.toContain(secret);
    }
  });

  it('the note route logs as rarely as /presence: one info on seq 1, warnings on seq 1, 2 and every 12th drop only', async () => {
    const app = router();
    await bindNew(app, PLAIN.id);
    for (let seq = 1; seq <= 30; seq += 1) await post(app, '/v1/scene/note', noteBody({ seq }));
    expect(log.info.mock.calls.length).toBe(1);
    participants = [];
    clock += 10_000;
    log.warn.mockClear();
    for (let seq = 1; seq <= 30; seq += 1) await post(app, '/v1/scene/note', noteBody({ seq }));
    expect(log.warn.mock.calls.length).toBe(4); // 1, 2, 12, 24
  });

  it('only a kept note is ever stored: notes, failures, looks and keeps write nothing; the shared client is never used', async () => {
    const app = router();
    await bindNew(app, PLAIN.id);
    for (let seq = 1; seq <= 5; seq += 1) await post(app, '/v1/scene/note', noteBody({ seq }));
    await post(app, '/v1/scene/note', noteBody({ seq: 6, note: undefined, failed: 'budget' }));
    await post(app, '/v1/scene/look', lookBody());
    await post(app, '/v1/scene/keep', keepBody());
    await post(app, '/v1/scene/still-url', urlBody());
    expect(sdb.calls.filter((c) => c.method === 'upsert')).toEqual([]);
    expect(sdb.notes).toEqual([]);
    expect(fake.flags).toEqual([]);
    expect(fake.interventions).toEqual([]);
    expect(objects.objectKeys()).toEqual([]);
    expect(db.touched).toEqual([]);
    // the scene store reads the booking of a session and (D3b, added by the builder) whether the
    // still-url's note is already stored; it writes nothing
    expect([...new Set(sdb.calls.map((c) => c.table))]).toEqual(['r1_meet_bookings', 'r1_integrity_scene_notes']);
    expect(sdb.calls.filter((c) => c.method === 'select').map((c) => [c.table, c.args[0]])).toEqual([
      ['r1_meet_bookings', 'id'], ['r1_meet_bookings', 'id'], ['r1_integrity_scene_notes', 'id'],
    ]);
  });

  it('no route reads a stored note or signs a GET for a scene frame', async () => {
    const app = router();
    await bindNew(app, PLAIN.id);
    objects.putObject(frameKey(PLAIN, '1-1'), jpeg(500));
    await post(app, '/v1/scene/still-done', doneBody());
    for (const path of ['/v1/scene/notes', '/v1/scene/frame', '/v1/scene/still', '/v1/scene/note/1-1', '/v1/scene/still-get']) {
      for (const method of ['get', 'post'] as const) {
        const res = await request(app)[method](path).set(BEARER).send({ booking_id: PLAIN.id, note_id: '1-1' });
        expect(res.status, `${method} ${path}`).toBe(404);
      }
    }
    expect(objects.countCalls('presignGet')).toBe(0);
    expect(sdb.calls.filter((c) => c.table === 'r1_integrity_scene_notes' && c.method === 'select' && c.args[0] !== 'id')).toEqual([]);
  });
});

// ── the fixture the three halves share ───────────────────────────────────────────────────────────

describe('the enum fixture', () => {
  it('app/r1-watch/tests/fixtures/scene_enums.json holds exactly the sees-order.md enums, lists and subjects', () => {
    const file = fileURLToPath(new URL('../../../r1-watch/tests/fixtures/scene_enums.json', import.meta.url));
    const text = readFileSync(file, 'utf8');
    expect(text.includes('\r')).toBe(false);
    const parsed = JSON.parse(text) as { enums: Record<string, string[]>; lists: Record<string, string[]>; subjects: string[] };
    expect(parsed.enums).toEqual(SPEC.enums);
    expect(Object.keys(parsed.enums)).toEqual(Object.keys(SPEC.enums));
    expect(parsed.lists).toEqual(SPEC.lists);
    expect(parsed.subjects).toEqual(['glasses', 'top', 'background', 'lighting', 'smile', 'hair', 'facial_hair', 'accessories', 'overall_look']);
    expect(Object.keys(parsed.enums).length + Object.keys(parsed.lists).length).toBe(15);
  });
});
