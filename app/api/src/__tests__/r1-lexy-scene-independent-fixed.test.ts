/**
 * The independent tester's four defect-exposing tests on the vision API (sees-api-independent-tests.md,
 * D1, D2, D3, D3b), moved into the suite once fixed. The test bodies are unchanged; the harnesses are
 * copied from r1-lexy-scene-independent.test.ts (the routes) and r1-lexy-scene-independent-s7.test.ts
 * (the utterances, scoped inside its describe so the two harnesses do not clash).
 *
 *  D1: before 0221, a post mixing a scene row with held candidate turns still stores the held turns.
 *  D2: a kept frame whose row cannot be written (0221 missing, or no attempt) is removed.
 *  D3: a note id of another epoch is refused on both still routes (400 field note_id).
 *  D3b: a stored kept note's frame is never signed again (409; the word is `stored`).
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
import { createR1IntegrityUtterancesRouter } from '../routes/r1-integrity-utterances.js';
import { createR1IntegrityUtterancesStore } from '../lib/r1/meet/integrity/utterances-store.js';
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

// ── LEFT-OUT (D2, D3, D3b; the routes harness above) ──

describe('LEFT-OUT routes', () => {
  it('LEFT-OUT D2: a frame whose kept note cannot be stored (0221 missing, or no attempt) is not left behind', async () => {
    const app = router();
    await bindNew(app, PLAIN.id);
    objects.putObject(frameKey(PLAIN, '1-1'), jpeg(500));
    sdb.missingTable = true;
    expect((await post(app, '/v1/scene/still-done', doneBody())).status).toBe(503);
    expect(objects.has(frameKey(PLAIN, '1-1'))).toBe(false);
    sdb.missingTable = false;
    sdb.attempts.clear();
    objects.putObject(frameKey(PLAIN, '1-2'), jpeg(500));
    expect((await post(app, '/v1/scene/still-done', doneBody({ note_id: '1-2' }))).status).toBe(409);
    expect(objects.has(frameKey(PLAIN, '1-2'))).toBe(false);
  });

  it('LEFT-OUT D3: a note id of another epoch is refused on both still routes (as /presence checks the episode\'s epoch)', async () => {
    const app = router();
    await bindNew(app, PLAIN.id);
    const url = await post(app, '/v1/scene/still-url', urlBody({ epoch: 1, note_id: '7-1' }));
    expect(url.status).toBe(400);
    expect(url.body).toEqual({ error: 'invalid_request', field: 'note_id' });
    objects.putObject(frameKey(PLAIN, '7-1'), jpeg(500));
    const done = await post(app, '/v1/scene/still-done', doneBody({ epoch: 1, note_id: '7-1' }));
    expect(done.status).toBe(400);
    expect(sdb.notes).toEqual([]);
  });

  it('LEFT-OUT D3b: once a kept note is stored, its frame cannot be signed for a new upload (the row would no longer match the object)', async () => {
    const app = router();
    await bindNew(app, PLAIN.id);
    objects.putObject(frameKey(PLAIN, '1-1'), jpeg(500));
    expect((await post(app, '/v1/scene/still-done', doneBody())).body).toEqual({ ok: true });
    const again = await post(app, '/v1/scene/still-url', urlBody({ note_id: '1-1' }));
    expect(again.status).toBe(409);
  });
});

// ── LEFT-OUT (D1; the utterances harness, inside the describe) ──

describe('LEFT-OUT S7', () => {
  const SECRET = 'w'.repeat(48);
  const BEARER = { Authorization: `Bearer ${SECRET}` };
  const NOW = Date.parse('2026-12-18T10:00:00.000Z');
  const S1 = '42000000-0000-4000-8000-000000000001';
  const R1 = '52000000-0000-4000-8000-000000000001';
  const LINE = 'Quokka-unique line: that blue shirt looks sharp on camera';

  type Row = Record<string, unknown>;
  const KINDS_0219 = ['face_first', 'face_repeat', 'face_past', 'face_answer', 'face_ack', 'video_stopped', 'second_person_ask', 'step_out', 'candidate_held'];
  const KINDS_0221 = [...KINDS_0219, 'scene_answer', 'compliment'];
  const BOT_KINDS = KINDS_0221.filter((k) => k !== 'candidate_held');
  const COLUMNS_0219 = ['session_id', 'round_id', 'episode_id', 'flag_id', 'kind', 'speaker', 'transcript_turn_index', 'text', 'source', 'spoken_at', 'played_ms', 'interrupted'];
  const COLUMNS_0221 = [...COLUMNS_0219, 'note_id', 'subject'];
  /** S7, typed in from sees-order.md. */
  const NOTE_KINDS = ['scene_answer', 'compliment', 'second_person_ask', 'step_out'];
  const SUBJECT_KINDS = ['scene_answer', 'compliment'];
  const SUBJECTS = ['glasses', 'top', 'background', 'lighting', 'smile', 'hair', 'facial_hair', 'accessories', 'overall_look'];
  const s7Allows = (kind: string, noteId: boolean, subject: boolean) =>
    (kind !== 'candidate_held' || (!noteId && !subject))
    && (!noteId || NOTE_KINDS.includes(kind))
    && (!subject || SUBJECT_KINDS.includes(kind))
    && (kind !== 'compliment' || (noteId && subject));

  // ── a fake r1_integrity_utterances, before or after 0221 ─────────────────────────────────────────

  interface Db {
    applied0221: boolean;
    utterances: Row[];
    upserts: Row[][];
    from(table: string): unknown;
  }

  function fakeDb(): Db {
    const db: Db = { applied0221: true, utterances: [], upserts: [], from: () => undefined };
    db.from = (table: string) => {
      const filters: Array<[string, unknown]> = [];
      let upsert: Row[] | null = null;
      const answer = () => {
        if (!upsert) {
          if (table !== 'call_sessions') return { data: null, error: { code: '42501', message: 'unexpected read' } };
          const rows = [{ id: S1, interview_round_id: R1 }];
          return { data: rows.filter((r) => filters.every(([k, v]) => (r as Row)[k] === v)), error: null };
        }
        const columns = db.applied0221 ? COLUMNS_0221 : COLUMNS_0219;
        const kinds = db.applied0221 ? KINDS_0221 : KINDS_0219;
        for (const row of upsert) {
          for (const key of Object.keys(row)) {
            // PostgREST refuses a column it does not know, for the whole statement.
            if (!columns.includes(key)) return { data: null, error: { code: 'PGRST204', message: `Could not find the '${key}' column of 'r1_integrity_utterances' in the schema cache` } };
          }
          if (!kinds.includes(String(row.kind))) return { data: null, error: { code: '23514', message: 'new row violates check constraint' } };
          if (db.applied0221) {
            const kind = String(row.kind);
            const noteOk = row.note_id == null || (/^[0-9]{1,6}-[0-9]{1,6}$/.test(String(row.note_id)) && NOTE_KINDS.includes(kind));
            const subjectOk = row.subject == null || (SUBJECTS.includes(String(row.subject)) && SUBJECT_KINDS.includes(kind));
            const complimentOk = kind !== 'compliment' || (row.note_id != null && row.subject != null);
            if (!noteOk || !subjectOk || !complimentOk) return { data: null, error: { code: '23514', message: 'new row violates check constraint' } };
          }
        }
        const inserted: Row[] = [];
        for (const row of upsert) {
          if (db.utterances.some((o) => o.speaker === row.speaker && o.transcript_turn_index === row.transcript_turn_index)) continue;
          const stored = { ...row, id: `u${db.utterances.length + 1}` };
          db.utterances.push(stored);
          inserted.push({ id: stored.id });
        }
        return { data: inserted, error: null };
      };
      const q: Record<string, unknown> = {};
      q.select = () => q;
      q.limit = () => q;
      q.eq = (k: string, v: unknown) => { filters.push([k, v]); return q; };
      q.upsert = (rows: Row[]) => { upsert = rows; db.upserts.push(rows); return q; };
      q.then = (resolve: (v: unknown) => unknown, reject?: (e: unknown) => unknown) => Promise.resolve(answer()).then(resolve, reject);
      return q;
    };
    return db;
  }

  let db: Db;
  let env: NodeJS.ProcessEnv;
  let log: { error: ReturnType<typeof vi.fn> };

  function app() {
    const server = express();
    server.use('/v1', express.json({ limit: '64kb' }), createR1IntegrityUtterancesRouter({
      store: createR1IntegrityUtterancesStore({ from: (t: string) => db.from(t) } as never), env, now: () => NOW, log: log as never,
    }));
    return server;
  }
  let turn = 0;
  const bot = (o: Row = {}): Row => ({
    episode_id: 'scene.1', kind: 'face_repeat', speaker: 'bot', transcript_turn_index: (turn += 2), text: LINE, source: 'generated',
    spoken_at: '2026-12-18T09:59:00.000Z', played_ms: 900, interrupted: false, ...o,
  });
  const held = (o: Row = {}): Row => ({ episode_id: 'scene.1', kind: 'candidate_held', speaker: 'candidate', transcript_turn_index: (turn += 2) + 1, ...o });
  const post = (rows: Row[]) => request(app()).post('/v1/utterances').set(BEARER).send({ session_id: S1, rows });

  beforeEach(() => {
    db = fakeDb();
    env = { R1_MEET_INTEGRITY: 'on' };
    log = { error: vi.fn() };
    turn = 0;
    vi.stubEnv('WORKER_CONTEXT_SECRET', SECRET);
  });
  afterEach(() => {
    vi.unstubAllEnvs();
  });

  it('LEFT-OUT D1: before 0221, a batch mixing her scene line with held candidate turns still stores the held turns', async () => {
    db.applied0221 = false;
    const res = await post([held({ transcript_turn_index: 41 }), held({ transcript_turn_index: 43 }), bot({ kind: 'step_out', note_id: '1-3', transcript_turn_index: 44 })]);
    // the held rows are what keeps those candidate turns out of scoring; the batch must not lose them
    expect(db.utterances.filter((r) => r.kind === 'candidate_held').map((r) => r.transcript_turn_index)).toEqual([41, 43]);
    expect(res.status).not.toBe(503);
  });
});
