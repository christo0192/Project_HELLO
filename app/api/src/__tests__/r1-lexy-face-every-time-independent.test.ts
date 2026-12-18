/**
 * Lexy vision PR 3, "she speaks every time the face is missing", tested independently of the builder.
 * Specification: C:/tmp/lexy-vision/briefs/pr3-api-thresholds-switch.md, plus the owner's ruling that
 * `on` means every candidate and `staff` means staff-trial bookings only. What the watcher really sends
 * (C:/tmp/lexy-vision/briefs/pr4-for-tester.md section 3) is checked against the API's schemas.
 *
 *  1. The switch matrix: R1_MEET_INTEGRITY x R1_LEXY_CAMERA_TRUTH x R1_LEXY_FACE_EVERY_TIME x the booking
 *     kind, on the bind, POST /presence and both still routes; with the face mode off the bind answer
 *     and the relayed packet are byte-identical to the same request without the face switch.
 *  2. The presence rule block: exact values and types, code-only, every other rule unchanged.
 *  3. POST /presence with `episode` and `machine`: both patterns at their bounds, the packet bytes, the
 *     packet size, and every step 1 behaviour.
 *  4. POST /presence/still-url and /presence/still-done: gate, auth, strict bodies, fence, capture,
 *     the signed URL, one key per episode, the cap (per machine, in memory), storage keys, no table
 *     writes, the erase.
 *  6. Phone isolation: no phone module reaches a file these commits changed.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';
import express from 'express';
import request from 'supertest';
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

import { createR1IntegrityInternalRouter, R1_INTEGRITY_STILL_URL_TTL_SEC, R1_LEXY_PRESENCE_STILL_CAP } from '../routes/r1-integrity.js';
import { createFakeIntegrity, liveBooking, type FakeIntegrity } from './support/r1-integrity-fake-store.js';
import { createFakeJobs } from './support/r1-integrity-jobs-fake.js';
import {
  createR1LexyPresenceRelay,
  r1LexyPresencePacket,
  type R1LexyPresence,
  type R1LexyPresenceRelay,
  type R1LexyPresenceRoomClient,
} from '../lib/r1/meet/media-ports.js';
import { r1LexyFaceEveryTimeSwitch, r1LexyFaceMode } from '../lib/r1/meet/integrity/switch.js';
import {
  R1_INTEGRITY_DEFAULT_RULES,
  R1_INTEGRITY_RULESET_VERSION,
  R1_INTEGRITY_RULE_IDS,
  R1_LEXY_PRESENCE_RULE,
  parseR1IntegrityRule,
  parseR1LexyPresenceRule,
  resolveR1IntegrityRules,
} from '../lib/r1/meet/integrity/rules.js';
import { R1_LEXY_PRESENCE_EPISODE, R1_LEXY_PRESENCE_MACHINE } from '../lib/r1/meet/integrity/wire.js';
import { MemoryR1ObjectStore, parseMemoryUrl } from '../lib/r1/recording/memory-store.js';
import { recordingPrefix } from '../lib/r1/recording/keys.js';
import { purgePrefix } from '../lib/r1/recording/erase.js';
import { roomNameForSession } from '../lib/room-provisioning.js';
import type { LiveKitEndpoint } from '../lib/livekit-endpoints.js';
import type { R1RecordingConfig } from '../lib/r1/recording/config.js';
import type { R1ObjectStore } from '../lib/r1/recording/store.js';

const SECRET = 'f'.repeat(48);
const BEARER = { Authorization: `Bearer ${SECRET}` };
const NOW = Date.parse('2026-12-14T10:45:00.000Z');
const BUCKET = 'ik-r1-recordings';
const PLAIN = liveBooking({
  id: '7e000000-0000-4000-8000-00000000a001',
  sessionId: '7e000000-0000-4000-8000-00000000a003',
  roundId: '7e000000-0000-4000-8000-00000000a004',
});
const STAFF = liveBooking({
  id: '7e000000-0000-4000-8000-00000000b001',
  sessionId: '7e000000-0000-4000-8000-00000000b003',
  roundId: '7e000000-0000-4000-8000-00000000b004',
  staffTrial: true,
});
const prefixOf = (b: typeof PLAIN) => recordingPrefix(b.roundId!, b.sessionId!);
const stillKey = (b: typeof PLAIN, episode: string) => `${prefixOf(b)}integrity/presence-${episode}.jpg`;
const JPEG = new Uint8Array([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10, 0x4a, 0x46]);
const ENDPOINT = { url: 'wss://lk.example.test', apiKey: 'k', apiSecret: 's', target: 'r1' } as LiveKitEndpoint;
const ENABLED = { enabled: true, status: 'enabled', s3: { bucket: BUCKET } } as unknown as R1RecordingConfig;

type Log = { info: ReturnType<typeof vi.fn>; warn: ReturnType<typeof vi.fn>; error: ReturnType<typeof vi.fn> };

let fake: FakeIntegrity;
let env: NodeJS.ProcessEnv;
let log: Log;
let relay: { relay: ReturnType<typeof vi.fn>; counts: Record<string, number> };
let objects: MemoryR1ObjectStore;
let config: () => R1RecordingConfig;

function router(options: { presenceRelay?: R1LexyPresenceRelay; objectStore?: () => R1ObjectStore } = {}) {
  const server = express();
  server.use('/v1', express.json({ limit: '64kb' }), createR1IntegrityInternalRouter({
    store: fake.store,
    push: vi.fn(async () => 'ok' as const) as never,
    participantEvents: async () => [],
    env,
    now: () => NOW,
    log: log as never,
    workerAuth: (_req, res) => { res.status(403).end(); },
    recordingConfig: () => config(),
    objectStore: options.objectStore ?? (() => objects),
    jobs: createFakeJobs(fake).store,
    pin: async () => undefined,
    presenceRelay: options.presenceRelay ?? (relay as unknown as R1LexyPresenceRelay),
  }));
  return server;
}

function setEnv(values: { meet?: string; camera?: string; face?: string; secret?: string }): void {
  for (const key of Object.keys(env)) delete env[key];
  if (values.meet !== undefined) env.R1_MEET_INTEGRITY = values.meet;
  if (values.camera !== undefined) env.R1_LEXY_CAMERA_TRUTH = values.camera;
  if (values.face !== undefined) env.R1_LEXY_FACE_EVERY_TIME = values.face;
  env.R1_INTEGRITY_SERVICE_SECRET = values.secret ?? SECRET;
}

const presenceBody = (overrides: Record<string, unknown> = {}): Record<string, unknown> => ({
  booking_id: PLAIN.id, epoch: 1, seq: 1, face: 'absent', faces: 0, video: 'on', why: 'ok', absent_ms: 1400, ...overrides,
});
const stillUrlBody = (overrides: Record<string, unknown> = {}): Record<string, unknown> => ({
  booking_id: STAFF.id, epoch: 1, episode: '1-1', bytes: 1000, sha256: 'a'.repeat(64), ...overrides,
});
const stillDoneBody = (overrides: Record<string, unknown> = {}): Record<string, unknown> => ({
  booking_id: STAFF.id, epoch: 1, episode: '1-1', ...overrides,
});
const bindNew = (app: express.Express, bookingId: string) =>
  request(app).post('/v1/bind').set(BEARER).send({ booking_id: bookingId, new_socket: true });

function allLogs(): Record<string, unknown>[] {
  return [...log.info.mock.calls, ...log.warn.mock.calls, ...log.error.mock.calls].map((c) => c[0] as Record<string, unknown>);
}

beforeEach(() => {
  fake = createFakeIntegrity();
  fake.bookings.set(PLAIN.id, PLAIN);
  fake.bookings.set(STAFF.id, STAFF);
  for (const b of [PLAIN, STAFF]) {
    fake.recordings.set(b.sessionId!, { status: 'ready', deleteRequested: false, bucket: BUCKET, prefix: prefixOf(b) });
  }
  env = {};
  setEnv({ meet: 'on', camera: 'on', face: 'on' });
  log = { info: vi.fn(), warn: vi.fn(), error: vi.fn() };
  relay = { relay: vi.fn(async () => 'relayed'), counts: {} };
  objects = new MemoryR1ObjectStore({ bucket: BUCKET, now: () => NOW });
  config = () => ENABLED;
  db.touched.length = 0;
});

// ── 1. the switch matrix ────────────────────────────────────────────────────────────────────────

type Meet = 'off' | 'staff' | 'on' | 'observe';
const meetSetting = (v: string | undefined): Meet => (v === 'staff' || v === 'on' || v === 'observe' ? v : 'off');
const cameraSetting = (v: string | undefined): 'off' | 'staff' | 'on' => (v === 'staff' || v === 'on' ? v : 'off');
const faceSetting = (v: string | undefined): 'off' | 'log' | 'staff' | 'on' => (v === 'log' || v === 'staff' || v === 'on' ? v : 'off');

/** The specification's model of one booking under one environment. */
function model(meet: string | undefined, camera: string | undefined, face: string | undefined, staffTrial: boolean) {
  const m = meetSetting(meet);
  const integrity = m === 'on' ? 'on' : m === 'observe' ? 'observe' : m === 'staff' ? (staffTrial ? 'on' : 'off') : 'off';
  const c = cameraSetting(camera);
  const cameraEff = c === 'on' || (c === 'staff' && staffTrial);
  const f = faceSetting(face);
  const faceMode = !cameraEff ? 'off' : f === 'log' ? 'log' : f === 'on' ? 'say' : f === 'staff' && staffTrial ? 'say' : 'off';
  const capture = integrity !== 'off' && staffTrial;
  return { meetOff: m === 'off', integrity, cameraOff: c === 'off', cameraEff, faceOff: f === 'off', faceMode, capture };
}

describe('1. the switch matrix (meet x camera x face x booking)', () => {
  const MEET = [undefined, 'off', 'staff', 'on', 'observe', 'garbage'];
  const CAMERA = [undefined, 'off', 'staff', 'on', 'garbage'];
  const FACE = [undefined, 'off', 'log', 'staff', 'on', 'garbage'];

  it('the switch reads the four words in any case and trims; everything else is off and invalid; never throws', () => {
    const cases: Array<[unknown, string, boolean]> = [
      [undefined, 'off', false], ['', 'off', false], ['  ', 'off', false], ['off', 'off', false], ['OFF', 'off', false],
      ['log', 'log', false], [' Log ', 'log', false], ['staff', 'staff', false], ['STAFF', 'staff', false],
      ['on', 'on', false], [' on\n', 'on', false], ['say', 'off', true], ['true', 'off', true], ['1', 'off', true],
      ['everyone', 'off', true], ['on staff', 'off', true], ['0n', 'off', true], ['logs', 'off', true],
      [5, 'off', true], [true, 'off', true], [{}, 'off', true],
    ];
    for (const [value, setting, invalid] of cases) {
      const source = value === undefined ? {} : { R1_LEXY_FACE_EVERY_TIME: value as string };
      expect(r1LexyFaceEveryTimeSwitch(source), JSON.stringify(value)).toEqual({ setting, invalid });
    }
    const hostile = new Proxy({}, { get() { throw new Error('no'); } }) as NodeJS.ProcessEnv;
    expect(() => r1LexyFaceEveryTimeSwitch(hostile)).not.toThrow();
    expect(r1LexyFaceEveryTimeSwitch(hostile).setting).toBe('off');
  });

  it('the pure face mode follows the owner\'s ruling: on = every candidate, staff = staff trials, nothing without the camera truth', () => {
    for (const staff of [true, false]) {
      for (const setting of ['off', 'log', 'staff', 'on'] as const) {
        expect(r1LexyFaceMode(setting, staff, false)).toBe('off');
      }
      expect(r1LexyFaceMode('off', staff, true)).toBe('off');
      expect(r1LexyFaceMode('log', staff, true)).toBe('log');
      expect(r1LexyFaceMode('on', staff, true)).toBe('say');
      expect(r1LexyFaceMode('staff', staff, true)).toBe(staff ? 'say' : 'off');
    }
  });

  for (const meet of MEET) {
    for (const camera of CAMERA) {
      for (const face of FACE) {
        for (const booking of [PLAIN, STAFF]) {
          const m = model(meet, camera, face, booking.staffTrial);
          const name = `meet=${String(meet)} camera=${String(camera)} face=${String(face)} ${booking.staffTrial ? 'staff' : 'ordinary'}`;
          it(name, async () => {
            setEnv({ meet, camera, face });
            const app = router();
            // bind
            const bound = await bindNew(app, booking.id);
            expect(bound.status).toBe(m.integrity === 'off' ? 404 : 200);
            if (bound.status === 200) {
              expect(Object.prototype.hasOwnProperty.call(bound.body, 'presence')).toBe(m.cameraEff);
              if (m.faceMode === 'off') {
                expect(Object.prototype.hasOwnProperty.call(bound.body, 'face_every_time')).toBe(false);
              } else {
                expect(bound.body.face_every_time).toEqual({ mode: m.faceMode, presence_ms: 200, presence_rule: { ...R1_LEXY_PRESENCE_RULE } });
              }
              expect(bound.body.capture).toBe(m.capture);
            }
            // presence, carrying both new fields as the watcher sends them
            const presence = await request(app).post('/v1/presence').set(BEARER)
              .send(presenceBody({ booking_id: booking.id, episode: '1-1', machine: 'local' }));
            const presenceOk = !m.meetOff && !m.cameraOff && m.integrity !== 'off' && m.cameraEff;
            expect(presence.status).toBe(presenceOk ? 200 : 404);
            if (presenceOk) {
              expect(presence.body).toEqual({ relayed: true });
              const sent = relay.relay.mock.calls[0]![2] as R1LexyPresence;
              if (m.faceMode === 'off') expect(sent).not.toHaveProperty('face_every_time');
              else expect(sent.face_every_time).toEqual({ face_mode: m.faceMode, episode: '1-1', machine: 'local' });
            } else {
              expect(relay.relay).not.toHaveBeenCalled();
            }
            // the still routes
            const stillOk = !m.meetOff && !m.cameraOff && !m.faceOff && m.integrity !== 'off' && m.faceMode !== 'off' && m.capture;
            const url = await request(app).post('/v1/presence/still-url').set(BEARER).send(stillUrlBody({ booking_id: booking.id }));
            expect(url.status).toBe(stillOk ? 200 : 404);
            if (stillOk) objects.putObject(stillKey(booking, '1-1'), JPEG, 'image/jpeg');
            const done = await request(app).post('/v1/presence/still-done').set(BEARER).send(stillDoneBody({ booking_id: booking.id }));
            expect(done.status).toBe(stillOk ? 200 : 404);
            if (stillOk) expect(done.body).toEqual({ ok: true });
            else expect(objects.objectKeys()).toEqual([]);
            // alerts: closed words only, the value itself never logged
            const errors = log.error.mock.calls.map((c) => c[0] as Record<string, unknown>);
            for (const entry of errors) expect(String(entry.error_category)).toMatch(/^r1_[a-z0-9_]+$/);
            expect(JSON.stringify(allLogs())).not.toContain('garbage');
            const faceAlerts = errors.filter((e) => e.error_category === 'r1_lexy_face_every_time_invalid');
            if (face !== 'garbage') expect(faceAlerts).toEqual([]);
            else if (!m.meetOff && m.cameraEff) expect(faceAlerts.length).toBeGreaterThan(0);
          });
        }
      }
    }
  }
});

describe('1b. with the face mode off nothing changes on the wire', () => {
  it('the bind answer with the mode off is byte-identical to the mode-on answer without face_every_time, for every way of being off', async () => {
    for (const booking of [PLAIN, STAFF]) {
      setEnv({ meet: 'on', camera: 'on', face: 'on' });
      const app = router();
      await bindNew(app, booking.id);
      const rebind = () => request(app).post('/v1/bind').set(BEARER).send({ booking_id: booking.id, epoch: 1 });
      const on = await rebind();
      expect(on.body.face_every_time.mode).toBe('say');
      const { face_every_time: _f, ...rest } = on.body as Record<string, unknown>;
      // face_every_time is the last key: removing it leaves the rest in the same order
      expect(Object.keys(on.body).at(-1)).toBe('face_every_time');
      const reference = JSON.stringify(rest);
      for (const face of [undefined, '', 'off', 'OFF', 'garbage', ...(booking.staffTrial ? [] : ['staff'])]) {
        if (face === undefined) delete env.R1_LEXY_FACE_EVERY_TIME;
        else env.R1_LEXY_FACE_EVERY_TIME = face;
        const off = await rebind();
        expect(off.status).toBe(200);
        expect(off.text, String(face)).toBe(reference);
        expect(off.headers['cache-control']).toBe('no-store');
      }
    }
  });

  it('the relayed packet with the mode off is byte-identical to a post without the new fields, whatever they hold', async () => {
    const sent: Uint8Array[] = [];
    const rooms = {
      listParticipants: vi.fn(async () => [{ identity: 'agent-AJ_1', kind: 4 }]),
      sendData: vi.fn(async (_room: string, data: Uint8Array) => { sent.push(data); }),
    };
    const real = createR1LexyPresenceRelay({ now: () => NOW, endpoint: () => ENDPOINT, rooms: () => rooms as unknown as R1LexyPresenceRoomClient });
    setEnv({ meet: 'on', camera: 'on', face: 'off' });
    const app = router({ presenceRelay: real });
    await bindNew(app, PLAIN.id);
    const reference = await request(app).post('/v1/presence').set(BEARER).send(presenceBody({ seq: 1 }));
    expect(reference.body).toEqual({ relayed: true });
    const referenceText = new TextDecoder().decode(sent[0]);
    expect(Object.keys(JSON.parse(referenceText))).toEqual(['v', 'kind', 'epoch', 'seq', 'face', 'faces', 'video', 'why', 'absent_ms']);
    const odd: Array<Record<string, unknown>> = [
      { episode: '1-1', machine: 'local' }, { episode: 'not valid' }, { machine: 'NOT VALID' }, { episode: 42, machine: null },
      { episode: { nested: true } }, { machine: ['a'] }, { episode: 'x'.repeat(40_000) }, { episode: null }, { machine: false },
    ];
    for (const [i, extra] of odd.entries()) {
      const res = await request(app).post('/v1/presence').set(BEARER).send(presenceBody({ seq: 1, ...extra }));
      expect(res.status, JSON.stringify(extra).slice(0, 60)).toBe(200);
      expect(res.body).toEqual({ relayed: true });
      expect(new TextDecoder().decode(sent[i + 1])).toBe(referenceText);
    }
    // and the same for the face switch on but the booking out of the face mode (staff, ordinary booking)
    env.R1_LEXY_FACE_EVERY_TIME = 'staff';
    await request(app).post('/v1/presence').set(BEARER).send(presenceBody({ seq: 1, episode: 'bad', machine: 'BAD' }));
    expect(new TextDecoder().decode(sent.at(-1))).toBe(referenceText);
  });

  it('the mode off still applies the step 1 fence and no_session to a post with the new fields', async () => {
    setEnv({ meet: 'on', camera: 'on', face: 'off' });
    const app = router();
    const stale = await request(app).post('/v1/presence').set(BEARER).send(presenceBody({ episode: 'bad', machine: 7 }));
    expect(stale.status).toBe(409);
    expect(stale.body).toEqual({ error: 'stale_epoch' });
    const early = liveBooking({ id: '7e000000-0000-4000-8000-00000000e001', sessionId: null });
    fake.bookings.set(early.id, early);
    await bindNew(app, early.id);
    const held = await request(app).post('/v1/presence').set(BEARER).send(presenceBody({ booking_id: early.id, episode: 'bad' }));
    expect(held.status).toBe(409);
    expect(held.body).toEqual({ error: 'no_session' });
  });
});

// ── 2. the presence rule block ──────────────────────────────────────────────────────────────────

describe('2. the presence rule block', () => {
  const EXACT = '"face_every_time":{"mode":"say","presence_ms":200,"presence_rule":{"interval_ms":200,"absent_s":1.4,"absent_ratio":1,"min_frame_coverage":0.75,"end_hits":5,"end_window":6}}}';

  it('the bind carries exactly these values, types and key order, as the last key', async () => {
    const app = router();
    const res = await bindNew(app, PLAIN.id);
    expect(res.text.endsWith(EXACT)).toBe(true);
    const block = res.body.face_every_time as Record<string, unknown>;
    expect(Object.keys(block)).toEqual(['mode', 'presence_ms', 'presence_rule']);
    const rule = block.presence_rule as Record<string, number>;
    expect(Object.keys(rule)).toEqual(['interval_ms', 'absent_s', 'absent_ratio', 'min_frame_coverage', 'end_hits', 'end_window']);
    for (const [k, v] of Object.entries(rule)) expect(typeof v, k).toBe('number');
    for (const k of ['interval_ms', 'end_hits', 'end_window']) expect(Number.isInteger(rule[k]), k).toBe(true);
    expect(Number.isInteger(block.presence_ms)).toBe(true);
    expect(block.presence_ms).toBe(rule.interval_ms);
    expect(rule).toEqual({ interval_ms: 200, absent_s: 1.4, absent_ratio: 1.0, min_frame_coverage: 0.75, end_hits: 5, end_window: 6 });
    env.R1_LEXY_FACE_EVERY_TIME = 'log';
    const logged = await request(app).post('/v1/bind').set(BEARER).send({ booking_id: PLAIN.id, epoch: 1 });
    expect(logged.text.endsWith(EXACT.replace('"mode":"say"', '"mode":"log"'))).toBe(true);
  });

  it('the code default is frozen, deep, and the answer is a copy (mutating it changes nothing)', async () => {
    expect(Object.isFrozen(R1_LEXY_PRESENCE_RULE)).toBe(true);
    expect(() => { (R1_LEXY_PRESENCE_RULE as { absent_s: number }).absent_s = 5; }).toThrow(TypeError);
    expect(R1_LEXY_PRESENCE_RULE.absent_s).toBe(1.4);
    const app = router();
    const a = await bindNew(app, PLAIN.id);
    a.body.face_every_time.presence_rule.absent_s = 9;
    const b = await request(app).post('/v1/bind').set(BEARER).send({ booking_id: PLAIN.id, epoch: 1 });
    expect(b.body.face_every_time.presence_rule.absent_s).toBe(1.4);
  });

  it('is code-only: no stored settings document and no environment variable changes it', async () => {
    const app = router();
    await bindNew(app, PLAIN.id);
    const reference = (await request(app).post('/v1/bind').set(BEARER).send({ booking_id: PLAIN.id, epoch: 1 })).body.face_every_time;
    const changedFaceAbsent = { face_absent: { ...R1_INTEGRITY_DEFAULT_RULES.face_absent, thresholds: { ...R1_INTEGRITY_DEFAULT_RULES.face_absent.thresholds, absent_s: 2 } } };
    const docs: unknown[] = [
      null,
      changedFaceAbsent,
      { presence: { absent_s: 3 } },
      { face_every_time: { presence_rule: { absent_s: 9 } } },
      { presence_rule: { interval_ms: 500 } },
      'garbage',
      [],
    ];
    for (const doc of docs) {
      fake.storedRules = doc;
      Object.assign(env, {
        R1_LEXY_PRESENCE_ABSENT_S: '9', R1_LEXY_PRESENCE_INTERVAL_MS: '500', R1_LEXY_PRESENCE_RULE: '{"absent_s":9}',
        R1_LEXY_FACE_ABSENT_S: '9', R1_LEXY_PRESENCE_MS: '500',
      });
      const res = await request(app).post('/v1/bind').set(BEARER).send({ booking_id: PLAIN.id, epoch: 1 });
      expect(res.status).toBe(200);
      expect(res.body.face_every_time, JSON.stringify(doc)).toEqual(reference);
    }
    // the stored settings refuse a presence key outright (it is not a rule id)
    expect(R1_INTEGRITY_RULE_IDS.some((id) => /presence|face_every/.test(id))).toBe(false);
    expect(resolveR1IntegrityRules({ presence: { absent_s: 3 } }).invalid).toBe('document');
    // nothing in rules.ts reads the environment or the database for it
    const rulesSource = readFileSync(fileURLToPath(new URL('../lib/r1/meet/integrity/rules.ts', import.meta.url)), 'utf8');
    expect(rulesSource).not.toMatch(/process\.env/);
    // the web admin mirror does not know the presence rule
    const webMirror = fileURLToPath(new URL('../../../web/src/lib/r1-integrity-rules.ts', import.meta.url));
    if (existsSync(webMirror)) expect(readFileSync(webMirror, 'utf8')).not.toMatch(/presence_rule|face_every_time|R1_LEXY_PRESENCE/);
  });

  it('face_absent (5 s, whole seconds) and every other rule are byte-identical in the bind with the mode on and off', async () => {
    const app = router();
    await bindNew(app, PLAIN.id);
    const answers: Record<string, string> = {};
    for (const face of ['on', 'log', 'staff', 'off', 'garbage']) {
      env.R1_LEXY_FACE_EVERY_TIME = face;
      const res = await request(app).post('/v1/bind').set(BEARER).send({ booking_id: PLAIN.id, epoch: 1 });
      answers[face] = JSON.stringify({ rules: res.body.rules, ruleset_version: res.body.ruleset_version });
    }
    expect(new Set(Object.values(answers)).size).toBe(1);
    expect(R1_INTEGRITY_RULESET_VERSION).toBe('r1-integrity-v1');
    expect(R1_INTEGRITY_DEFAULT_RULES.face_absent.thresholds).toEqual({ absent_s: 5, min_frame_coverage: 0.7, absent_ratio: 0.9 });
    const withAbsent = (absent_s: number) => ({ ...R1_INTEGRITY_DEFAULT_RULES.face_absent, thresholds: { ...R1_INTEGRITY_DEFAULT_RULES.face_absent.thresholds, absent_s } });
    expect(parseR1IntegrityRule('face_absent', withAbsent(1.4))).toBeNull();
    expect(parseR1IntegrityRule('face_absent', withAbsent(1))).not.toBeNull();
    expect(parseR1IntegrityRule('face_absent', withAbsent(5))).not.toBeNull();
  });

  describe('the bounds of parseR1LexyPresenceRule', () => {
    const base = { ...R1_LEXY_PRESENCE_RULE };
    const ok = (over: Record<string, unknown>) => parseR1LexyPresenceRule({ ...base, ...over });

    it('the code default passes, and every value 1.0 .. 10.0 in steps of 0.1 passes for absent_s', () => {
      expect(parseR1LexyPresenceRule(R1_LEXY_PRESENCE_RULE)).toEqual(base);
      for (let k = 10; k <= 100; k += 1) expect(ok({ absent_s: k / 10 }), String(k / 10)).not.toBeNull();
      for (const v of [1.4, 2.3, 3.3, 7.7, 9.9, 0.1 * 14, 1.1 + 0.3]) expect(ok({ absent_s: v }), String(v)).not.toBeNull();
    });

    it.each<[string, unknown, boolean]>([
      ['interval_ms', 100, true], ['interval_ms', 500, true], ['interval_ms', 99, false], ['interval_ms', 501, false], ['interval_ms', 200.5, false],
      ['absent_s', 1, true], ['absent_s', 10, true], ['absent_s', 0.9, false], ['absent_s', 10.1, false], ['absent_s', 1.45, false], ['absent_s', 1.41, false],
      ['absent_ratio', 0.5, true], ['absent_ratio', 1, true], ['absent_ratio', 0.49, false], ['absent_ratio', 1.01, false], ['absent_ratio', 0.77, true],
      ['min_frame_coverage', 0.1, true], ['min_frame_coverage', 1, true], ['min_frame_coverage', 0.09, false], ['min_frame_coverage', 1.01, false],
      ['end_window', 1, false /* end_hits 5 > 1 */], ['end_window', 20, true], ['end_window', 21, false], ['end_window', 6.5, false], ['end_window', 0, false],
      ['end_hits', 1, true], ['end_hits', 6, true], ['end_hits', 7, false], ['end_hits', 0, false], ['end_hits', 2.5, false],
    ])('%s = %s: %s', (field, value, pass) => {
      expect(ok({ [field]: value }) !== null).toBe(pass);
    });

    it('refuses every non-number, non-finite value, a missing key and an unknown key', () => {
      for (const field of Object.keys(base)) {
        for (const bad of [Number.NaN, Number.POSITIVE_INFINITY, Number.NEGATIVE_INFINITY, '200', null, true, [], {}]) {
          expect(ok({ [field]: bad }), `${field}=${String(bad)}`).toBeNull();
        }
        const { [field as keyof typeof base]: _gone, ...missing } = base;
        expect(parseR1LexyPresenceRule(missing), `missing ${field}`).toBeNull();
      }
      expect(ok({ extra: 1 })).toBeNull();
      expect(ok({ end_hits: 20, end_window: 20 })).not.toBeNull();
      expect(ok({ end_hits: 20, end_window: 19 })).toBeNull();
      for (const bad of [null, undefined, 'x', 7, [], [base]]) expect(parseR1LexyPresenceRule(bad)).toBeNull();
    });
  });
});

// ── 3. POST /presence with the new fields ───────────────────────────────────────────────────────

describe('3. POST /presence: episode and machine', () => {
  const GOOD_EPISODES = ['0-0', '1-1', '1-1000', '999999-999999', '123456-1', '1-123456', '000001-000001'];
  const BAD_EPISODES: unknown[] = [
    '', '-', '1-', '-1', '1', '11', '1234567-1', '1-1234567', '1_1', '1--1', '1-1-1', ' 1-1', '1-1 ', '1-1\n', '\n1-1', 'a-1', '1-a',
    '１-1', '١-1', '1‐1', '1−1', '+1-1', '1.0-1', '1e3-1', 'x'.repeat(50_000), 11, 1.1, -1, null, true, false, [], ['1-1'], {}, { e: '1-1' },
  ];
  const GOOD_MACHINES = ['a', '0', 'local', 'unknown', 'e784079b449483', '3d8d9e4f2a1b6c', 'a'.repeat(32), '0'.repeat(32)];
  const BAD_MACHINES: unknown[] = [
    '', 'a'.repeat(33), 'Local', 'LOCAL', 'loc-al', 'loc_al', 'loc al', 'loc.al', 'lócal', 'ｌocal', 'local\n', ' local', 'local ', 'loc/al',
    '😀', 'x'.repeat(50_000), 123, 0, null, true, [], ['local'], {},
  ];

  it('the exported patterns are the specification\'s', () => {
    expect(R1_LEXY_PRESENCE_EPISODE.source).toBe('^[0-9]{1,6}-[0-9]{1,6}$');
    expect(R1_LEXY_PRESENCE_MACHINE.source).toBe('^[a-z0-9]{1,32}$');
    expect(R1_LEXY_PRESENCE_EPISODE.flags).toBe('');
    expect(R1_LEXY_PRESENCE_MACHINE.flags).toBe('');
  });

  for (const face of ['say', 'log'] as const) {
    describe(`mode ${face}`, () => {
      beforeEach(() => { env.R1_LEXY_FACE_EVERY_TIME = face === 'say' ? 'on' : 'log'; });

      it('every valid episode and machine, alone and together, with face present and absent, is relayed unchanged', async () => {
        const app = router();
        await bindNew(app, PLAIN.id);
        let seq = 1;
        // Review L3 (2026-12-17): an episode must be of the body's epoch (1 here), so only those are relayed.
        const ofEpoch = GOOD_EPISODES.filter((episode) => Number(episode.split('-')[0]) === 1);
        const cases: Array<Record<string, unknown>> = [
          {},
          ...ofEpoch.map((episode) => ({ episode })),
          ...GOOD_MACHINES.map((machine) => ({ machine })),
          ...ofEpoch.map((episode, i) => ({ episode, machine: GOOD_MACHINES[i % GOOD_MACHINES.length] })),
        ];
        for (const extra of cases) {
          for (const state of [{ face: 'absent', faces: 0 }, { face: 'present', faces: 1 }, { face: 'unknown', faces: 0, video: 'stalled', why: 'stalled' }]) {
            relay.relay.mockClear();
            const res = await request(app).post('/v1/presence').set(BEARER).send(presenceBody({ seq: seq++, ...state, ...extra }));
            expect(res.status, JSON.stringify(extra)).toBe(200);
            const sent = relay.relay.mock.calls[0]![2] as Record<string, unknown>;
            expect(Object.keys(sent)).toEqual(['epoch', 'seq', 'face', 'faces', 'video', 'why', 'absent_ms', 'face_every_time']);
            expect(sent.face_every_time).toEqual({ face_mode: face, episode: extra.episode ?? null, machine: extra.machine ?? null });
          }
        }
      });

      it.each(BAD_EPISODES.map((v) => [typeof v === 'string' && v.length > 60 ? `${v.length} chars` : JSON.stringify(v), v]))(
        'a bad episode %s is 400 field episode (alone, with a good machine, and with a bad machine), nothing relayed',
        async (_name, value) => {
          const app = router();
          await bindNew(app, PLAIN.id);
          for (const extra of [{ episode: value }, { episode: value, machine: 'local' }, { episode: value, machine: 'BAD' }]) {
            const res = await request(app).post('/v1/presence').set(BEARER).send(presenceBody(extra));
            expect(res.status).toBe(400);
            expect(res.body).toEqual({ error: 'invalid_request', field: 'episode' });
          }
          expect(relay.relay).not.toHaveBeenCalled();
        },
      );

      it.each(BAD_MACHINES.map((v) => [typeof v === 'string' && v.length > 60 ? `${v.length} chars` : JSON.stringify(v), v]))(
        'a bad machine %s is 400 field machine (alone and with a good episode), nothing relayed',
        async (_name, value) => {
          const app = router();
          await bindNew(app, PLAIN.id);
          for (const extra of [{ machine: value }, { machine: value, episode: '1-1' }]) {
            const res = await request(app).post('/v1/presence').set(BEARER).send(presenceBody(extra));
            expect(res.status).toBe(400);
            expect(res.body).toEqual({ error: 'invalid_request', field: 'machine' });
          }
          expect(relay.relay).not.toHaveBeenCalled();
        },
      );
    });
  }

  it('the packet carries the new keys unchanged, nothing else new, a fixed key set of 12, v still 1', async () => {
    const sent: Uint8Array[] = [];
    const rooms = {
      listParticipants: vi.fn(async () => [{ identity: 'agent-AJ_1', kind: 4 }]),
      sendData: vi.fn(async (_room: string, data: Uint8Array) => { sent.push(data); }),
    };
    const real = createR1LexyPresenceRelay({ now: () => NOW, endpoint: () => ENDPOINT, rooms: () => rooms as unknown as R1LexyPresenceRoomClient });
    const app = router({ presenceRelay: real });
    await bindNew(app, PLAIN.id);
    await request(app).post('/v1/presence').set(BEARER).send(presenceBody({ seq: 1, episode: '1-7', machine: 'e784079b449483' }));
    await request(app).post('/v1/presence').set(BEARER).send(presenceBody({ seq: 2, face: 'present', faces: 1, absent_ms: 0, episode: '1-7' }));
    await request(app).post('/v1/presence').set(BEARER).send(presenceBody({ seq: 3, face: 'present', faces: 2, absent_ms: 0 }));
    expect(sent.map((d) => new TextDecoder().decode(d))).toEqual([
      '{"v":1,"kind":"presence","epoch":1,"seq":1,"face":"absent","faces":0,"video":"on","why":"ok","absent_ms":1400,"face_mode":"say","episode":"1-7","machine":"e784079b449483"}',
      '{"v":1,"kind":"presence","epoch":1,"seq":2,"face":"present","faces":1,"video":"on","why":"ok","absent_ms":0,"face_mode":"say","episode":"1-7","machine":null}',
      '{"v":1,"kind":"presence","epoch":1,"seq":3,"face":"present","faces":2,"video":"on","why":"ok","absent_ms":0,"face_mode":"say","episode":null,"machine":null}',
    ]);
    // nothing names the booking, the session, the room or the candidate
    const text = sent.map((d) => new TextDecoder().decode(d)).join('');
    for (const id of [PLAIN.id, PLAIN.sessionId!, roomNameForSession(PLAIN.sessionId!), PLAIN.recallBotId!]) expect(text).not.toContain(id);
    // still one reliable send on r1presence, addressed to the agent only
    for (const call of rooms.sendData.mock.calls as unknown as unknown[][]) {
      expect(call[3]).toEqual({ topic: 'r1presence', destinationIdentities: ['agent-AJ_1'] });
    }
  });

  it('the largest possible packet stays under the voice receiver\'s SIGHT_MAX_PACKET_BYTES', () => {
    const voice = fileURLToPath(new URL('../../../voice-livekit/r1_lexy_sight.py', import.meta.url));
    const limit = Number(/^SIGHT_MAX_PACKET_BYTES\s*=\s*(\d+)/m.exec(readFileSync(voice, 'utf8'))![1]);
    expect(limit).toBe(512);
    const largest = r1LexyPresencePacket({
      epoch: 1_000_000, seq: 2_000_000_000, face: 'unknown', faces: 32, video: 'stalled', why: 'speaker_view', absent_ms: 86_400_000,
      face_every_time: { face_mode: 'log', episode: '999999-999999', machine: 'z'.repeat(32) },
    });
    expect(largest.byteLength).toBeLessThan(limit);
    expect(largest.byteLength).toBeLessThan(260);
  });

  it('step 1 still holds with the mode on: 404 before authentication while the camera switch is off', async () => {
    for (const camera of [undefined, 'off', 'garbage']) {
      setEnv({ meet: 'on', camera, face: 'on' });
      const app = router();
      for (const headers of [{}, { Authorization: 'Bearer nope' }, BEARER]) {
        const res = await request(app).post('/v1/presence').set(headers).send(presenceBody({ episode: 'bad', machine: 'BAD' }));
        expect(res.status).toBe(404);
        expect(res.body).toEqual({ error: 'not_found' });
      }
      setEnv({ meet: 'on', camera, face: 'on', secret: '' });
      expect((await request(router()).post('/v1/presence').send({ junk: 1 })).status).toBe(404);
    }
    expect(fake.calls).toEqual([]);
    expect(relay.relay).not.toHaveBeenCalled();
  });

  it('step 1 still holds with the mode on: the fence, then 409 no_session; a bad field is 400 before the fence', async () => {
    const app = router();
    // no lease: a good post is 409 stale_epoch, a bad field is 400 (checked before the fence)
    expect((await request(app).post('/v1/presence').set(BEARER).send(presenceBody({ episode: '1-1', machine: 'local' }))).body).toEqual({ error: 'stale_epoch' });
    expect((await request(app).post('/v1/presence').set(BEARER).send(presenceBody({ episode: 'bad' }))).status).toBe(400);
    await bindNew(app, PLAIN.id);
    expect((await request(app).post('/v1/presence').set(BEARER).send(presenceBody({ epoch: 2, episode: '1-1' }))).status).toBe(409);
    expect((await request(app).post('/v1/presence').set(BEARER).send(presenceBody({ epoch: 2, machine: 'BAD' }))).body).toEqual({ error: 'invalid_request', field: 'machine' });
    expect((await request(app).post('/v1/presence').set(BEARER).send(presenceBody({ epoch: 1, episode: '1-1' }))).status).toBe(200);
    const early = liveBooking({ id: '7e000000-0000-4000-8000-00000000e002', sessionId: null });
    fake.bookings.set(early.id, early);
    await bindNew(app, early.id);
    const held = await request(app).post('/v1/presence').set(BEARER).send(presenceBody({ booking_id: early.id, episode: '1-1', machine: 'local' }));
    expect(held.status).toBe(409);
    expect(held.body).toEqual({ error: 'no_session' });
    expect(relay.relay).toHaveBeenCalledTimes(1);
  });

  it('step 1 still holds with the mode on: every relay outcome other than relayed answers 200 relayed:false', async () => {
    const app = router();
    await bindNew(app, PLAIN.id);
    for (const outcome of ['no_agent', 'no_room', 'unconfigured', 'failed']) {
      relay.relay.mockResolvedValueOnce(outcome);
      const res = await request(app).post('/v1/presence').set(BEARER).send(presenceBody({ episode: '1-1', machine: 'local' }));
      expect(res.status).toBe(200);
      expect(res.body).toEqual({ relayed: false });
    }
    const rooms = {
      listParticipants: vi.fn(async () => [{ identity: 'agent-AJ_1', kind: 4 }]),
      sendData: vi.fn(() => new Promise(() => undefined)),
    };
    const hanging = createR1LexyPresenceRelay({ now: () => NOW, endpoint: () => ENDPOINT, rooms: () => rooms as unknown as R1LexyPresenceRoomClient, timeoutMs: 30 });
    const app2 = router({ presenceRelay: hanging });
    const res = await request(app2).post('/v1/presence').set(BEARER).send(presenceBody({ episode: '1-1', machine: 'local' }));
    expect(res.body).toEqual({ relayed: false });
  });

  it('the presence route writes nothing and never touches the database client, mode on', async () => {
    const app = router();
    await bindNew(app, PLAIN.id);
    fake.calls.length = 0;
    for (let seq = 1; seq <= 4; seq += 1) await request(app).post('/v1/presence').set(BEARER).send(presenceBody({ seq, episode: `1-${seq}`, machine: 'local' }));
    expect([...new Set(fake.calls)].sort()).toEqual(['binding', 'booking']);
    expect(db.touched).toEqual([]);
  });
});

// ── 4. the presence still routes ────────────────────────────────────────────────────────────────

describe('4. the presence still routes', () => {
  const URL_PATH = '/v1/presence/still-url';
  const DONE_PATH = '/v1/presence/still-done';

  async function bound(app: express.Express = router(), booking = STAFF) {
    expect((await bindNew(app, booking.id)).status).toBe(200);
    return app;
  }

  describe('the gate before authentication', () => {
    it.each<[string, Record<string, string | undefined>]>([
      ['camera unset', { camera: undefined, face: 'on' }],
      ['camera off', { camera: 'off', face: 'on' }],
      ['camera garbage', { camera: 'garbage', face: 'on' }],
      ['face unset', { camera: 'on', face: undefined }],
      ['face off', { camera: 'on', face: 'off' }],
      ['face garbage', { camera: 'on', face: 'garbage' }],
      ['meet off', { meet: 'off', camera: 'on', face: 'on' }],
    ])('%s: 404 for every bearer and body, having read nothing', async (_name, values) => {
      setEnv({ meet: 'on', ...values });
      for (const p of [URL_PATH, DONE_PATH]) {
        for (const headers of [{}, { Authorization: 'Bearer nope' }, BEARER]) {
          for (const body of [stillUrlBody(), { junk: true }]) {
            const res = await request(router()).post(p).set(headers).send(body);
            expect(res.status).toBe(404);
            expect(res.body).toEqual({ error: 'not_found' });
            expect(res.headers['cache-control']).toBe('no-store');
          }
        }
      }
      setEnv({ meet: 'on', ...values, secret: '' });
      expect((await request(router()).post(URL_PATH).send(stillUrlBody())).status).toBe(404);
      expect(fake.calls).toEqual([]);
      expect(objects.calls).toEqual([]);
    });
  });

  describe('authentication', () => {
    it.each([
      ['missing', {}],
      ['wrong, same length', { Authorization: `Bearer ${'z'.repeat(48)}` }],
      ['lower-case scheme', { Authorization: `bearer ${SECRET}` }],
      ['bare secret', { Authorization: SECRET }],
      ['worker header', { 'X-Worker-Token': SECRET }],
    ])('%s: 401 with no body, nothing read', async (_name, headers) => {
      const app = await bound();
      fake.calls.length = 0;
      for (const p of [URL_PATH, DONE_PATH]) {
        const res = await request(app).post(p).set(headers as Record<string, string>).send(stillUrlBody());
        expect(res.status).toBe(401);
        expect(res.text).toBe('');
      }
      expect(fake.calls).toEqual([]);
      expect(objects.calls).toEqual([]);
    });

    it('a secret shorter than 32 characters fails closed with 503', async () => {
      setEnv({ meet: 'on', camera: 'on', face: 'on', secret: 'a'.repeat(31) });
      const res = await request(router()).post(URL_PATH).set({ Authorization: `Bearer ${'a'.repeat(31)}` }).send(stillUrlBody());
      expect(res.status).toBe(503);
      expect(res.body).toEqual({ error: 'integrity_auth_not_configured' });
    });
  });

  describe('strict bodies', () => {
    const URL_REFUSED: Array<[string, Record<string, unknown>, string]> = [
      ['booking_id upper case', { booking_id: STAFF.id.toUpperCase() }, 'booking_id'],
      ['booking_id number', { booking_id: 7 }, 'booking_id'],
      ['booking_id null', { booking_id: null }, 'booking_id'],
      ['epoch 0', { epoch: 0 }, 'epoch'],
      ['epoch above 1e6', { epoch: 1_000_001 }, 'epoch'],
      ['epoch fraction', { epoch: 1.5 }, 'epoch'],
      ['epoch string', { epoch: '1' }, 'epoch'],
      ['epoch boolean', { epoch: true }, 'epoch'],
      ['episode empty', { episode: '' }, 'episode'],
      ['episode 7 digits', { episode: '1234567-1' }, 'episode'],
      ['episode slash', { episode: '1/1' }, 'episode'],
      ['episode traversal', { episode: '../../x' }, 'episode'],
      ['episode trailing newline', { episode: '1-1\n' }, 'episode'],
      ['episode number', { episode: 11 }, 'episode'],
      ['episode null', { episode: null }, 'episode'],
      ['bytes 0', { bytes: 0 }, 'bytes'],
      ['bytes 307201', { bytes: 307_201 }, 'bytes'],
      ['bytes negative', { bytes: -1 }, 'bytes'],
      ['bytes fraction', { bytes: 1.5 }, 'bytes'],
      ['bytes string', { bytes: '1000' }, 'bytes'],
      ['bytes boolean', { bytes: true }, 'bytes'],
      ['bytes null', { bytes: null }, 'bytes'],
      ['bytes huge', { bytes: 1e300 }, 'bytes'],
      ['sha256 63', { sha256: 'a'.repeat(63) }, 'sha256'],
      ['sha256 65', { sha256: 'a'.repeat(65) }, 'sha256'],
      ['sha256 upper case', { sha256: 'A'.repeat(64) }, 'sha256'],
      ['sha256 not hex', { sha256: 'g'.repeat(64) }, 'sha256'],
      ['sha256 number', { sha256: 1 }, 'sha256'],
      ['unknown key n', { n: 1 }, 'n'],
      ['unknown key detection_id', { detection_id: 'x' }, 'detection_id'],
      ['unknown key job_id', { job_id: 'x' }, 'job_id'],
      ['unknown key name', { name: 'Jane' }, 'name'],
    ];

    it.each(URL_REFUSED)('still-url: %s is 400 naming the field', async (_name, over, field) => {
      const app = await bound();
      const res = await request(app).post(URL_PATH).set(BEARER).send(stillUrlBody(over));
      expect(res.status).toBe(400);
      expect(res.body).toEqual({ error: 'invalid_request', field });
      expect(objects.countCalls('presignPut')).toBe(0);
    });

    it.each(['booking_id', 'epoch', 'episode', 'bytes', 'sha256'])('still-url: a missing %s is 400', async (field) => {
      const app = await bound();
      const sent = stillUrlBody();
      delete sent[field];
      expect((await request(app).post(URL_PATH).set(BEARER).send(sent)).body).toEqual({ error: 'invalid_request', field });
    });

    it('still-url: the exact bounds pass (bytes 1 and 307200, epoch 1, the longest episode)', async () => {
      const app = await bound();
      // Review L3 (2026-12-17): the longest episode OF EPOCH 1 (an episode must be of the body's epoch).
      for (const over of [{ bytes: 1 }, { bytes: 307_200 }, { episode: '1-999999' }, { sha256: '0123456789abcdef'.repeat(4) }]) {
        const res = await request(app).post(URL_PATH).set(BEARER).send(stillUrlBody(over));
        expect(res.status, JSON.stringify(over)).toBe(200);
      }
    });

    it.each<[string, Record<string, unknown>, string]>([
      ['bytes (a still-url key)', { bytes: 10 }, 'bytes'],
      ['sha256 (a still-url key)', { sha256: 'a'.repeat(64) }, 'sha256'],
      ['n', { n: 1 }, 'n'],
      ['episode bad', { episode: '1-' }, 'episode'],
      ['epoch 0', { epoch: 0 }, 'epoch'],
      ['booking_id bad', { booking_id: 'x' }, 'booking_id'],
    ])('still-done: %s is 400', async (_name, over, field) => {
      const app = await bound();
      const res = await request(app).post(DONE_PATH).set(BEARER).send(stillDoneBody(over));
      expect(res.body).toEqual({ error: 'invalid_request', field });
    });

    it('a body that is not an object, or carries __proto__, is refused', async () => {
      const app = await bound();
      for (const p of [URL_PATH, DONE_PATH]) {
        for (const raw of ['[]', '{}', 'null', `{"booking_id":"${STAFF.id}","epoch":1,"episode":"1-1","__proto__":{"x":1}}`]) {
          const res = await request(app).post(p).set(BEARER).set('Content-Type', 'application/json').send(raw);
          expect(res.status, `${p} ${raw}`).toBe(400);
        }
      }
    });
  });

  describe('the booking, the fence and the attempt', () => {
    it('an unknown booking, or one whose integrity mode is off, is 404', async () => {
      const app = await bound();
      const unknown = '7e000000-0000-4000-8000-00000000ffff';
      expect((await request(app).post(URL_PATH).set(BEARER).send(stillUrlBody({ booking_id: unknown }))).status).toBe(404);
      env.R1_MEET_INTEGRITY = 'staff';
      expect((await request(app).post(URL_PATH).set(BEARER).send(stillUrlBody({ booking_id: PLAIN.id }))).status).toBe(404);
      expect((await request(app).post(URL_PATH).set(BEARER).send(stillUrlBody())).status).toBe(200);
    });

    it('the fence: no lease, another epoch, another bot are 409 stale_epoch; nothing presigned', async () => {
      const app = router();
      expect((await request(app).post(URL_PATH).set(BEARER).send(stillUrlBody())).body).toEqual({ error: 'stale_epoch' });
      expect((await request(app).post(DONE_PATH).set(BEARER).send(stillDoneBody())).body).toEqual({ error: 'stale_epoch' });
      await bindNew(app, STAFF.id);
      await bindNew(app, STAFF.id); // epoch 2
      expect((await request(app).post(URL_PATH).set(BEARER).send(stillUrlBody({ epoch: 1 }))).body).toEqual({ error: 'stale_epoch' });
      expect((await request(app).post(URL_PATH).set(BEARER).send(stillUrlBody({ epoch: 3 }))).body).toEqual({ error: 'stale_epoch' });
      fake.bindings.set(STAFF.id, { epoch: 2, recallBotId: '7e000000-0000-4000-8000-00000000dead' });
      expect((await request(app).post(URL_PATH).set(BEARER).send(stillUrlBody({ epoch: 2 }))).body).toEqual({ error: 'stale_epoch' });
      expect(objects.countCalls('presignPut')).toBe(0);
    });

    it('no session or no round: 409 no_session, after the fence', async () => {
      for (const [i, over] of [{ sessionId: null }, { roundId: null }].entries()) {
        const early = liveBooking({ id: `7e000000-0000-4000-8000-00000000e00${i + 3}`, staffTrial: true, ...over });
        fake.bookings.set(early.id, early);
        const app = router();
        expect((await request(app).post(URL_PATH).set(BEARER).send(stillUrlBody({ booking_id: early.id }))).body).toEqual({ error: 'stale_epoch' });
        await bindNew(app, early.id);
        for (const p of [URL_PATH, DONE_PATH]) {
          const res = await request(app).post(p).set(BEARER).send(stillUrlBody({ booking_id: early.id, ...(p === DONE_PATH ? { bytes: undefined, sha256: undefined } : {}) }));
          expect(res.status).toBe(409);
          expect(res.body).toEqual({ error: 'no_session' });
        }
      }
    });

    it('the recording row: none 409 no_recording; deleted or delete requested 409 erased; another bucket, prefix or disabled storage 503', async () => {
      const app = await bound();
      const cases: Array<[() => void, number, string]> = [
        [() => fake.recordings.delete(STAFF.sessionId!), 409, 'no_recording'],
        [() => fake.recordings.set(STAFF.sessionId!, { status: 'deleted', deleteRequested: false, bucket: BUCKET, prefix: prefixOf(STAFF) }), 409, 'erased'],
        [() => fake.recordings.set(STAFF.sessionId!, { status: 'ready', deleteRequested: true, bucket: BUCKET, prefix: prefixOf(STAFF) }), 409, 'erased'],
        [() => fake.recordings.set(STAFF.sessionId!, { status: 'ready', deleteRequested: false, bucket: 'other', prefix: prefixOf(STAFF) }), 503, 'storage_unavailable'],
        [() => fake.recordings.set(STAFF.sessionId!, { status: 'ready', deleteRequested: false, bucket: BUCKET, prefix: prefixOf(PLAIN) }), 503, 'storage_unavailable'],
        [() => { config = () => ({ enabled: false, status: 'disabled' }) as unknown as R1RecordingConfig; }, 503, 'storage_unavailable'],
      ];
      for (const [arrange, status, error] of cases) {
        fake.recordings.set(STAFF.sessionId!, { status: 'ready', deleteRequested: false, bucket: BUCKET, prefix: prefixOf(STAFF) });
        config = () => ENABLED;
        arrange();
        const res = await request(app).post(URL_PATH).set(BEARER).send(stillUrlBody());
        expect(res.status, error).toBe(status);
        expect(res.body).toEqual({ error });
      }
      expect(objects.countCalls('presignPut')).toBe(0);
    });
  });

  describe('who may capture: staff trials only (the bind\'s capture), whatever the face switch', () => {
    for (const face of ['on', 'log', 'staff']) {
      for (const meet of ['on', 'observe']) {
        it(`face=${face} meet=${meet}: an ordinary candidate's still is refused (404) and nothing is stored; a staff trial's is presigned`, async () => {
          setEnv({ meet, camera: 'on', face });
          const app = router();
          await bindNew(app, PLAIN.id);
          await bindNew(app, STAFF.id);
          const plainBind = await request(app).post('/v1/bind').set(BEARER).send({ booking_id: PLAIN.id, epoch: 1 });
          expect(plainBind.body.capture).toBe(false);
          for (const p of [URL_PATH, DONE_PATH]) {
            const res = await request(app).post(p).set(BEARER).send(p === URL_PATH ? stillUrlBody({ booking_id: PLAIN.id }) : stillDoneBody({ booking_id: PLAIN.id }));
            expect(res.status).toBe(404);
          }
          expect(objects.countCalls('presignPut')).toBe(0);
          const staff = await request(app).post(URL_PATH).set(BEARER).send(stillUrlBody());
          expect(staff.status).toBe(face === 'staff' || face === 'on' || face === 'log' ? 200 : 404);
          // the only key ever signed belongs to the staff trial
          expect(objects.callsOf('presignPut').map((c) => c.key)).toEqual([stillKey(STAFF, '1-1')]);
        });
      }
    }

    it('even an object someone put under an ordinary candidate\'s key cannot be verified through still-done (404, not read)', async () => {
      const app = router();
      await bindNew(app, PLAIN.id);
      objects.putObject(stillKey(PLAIN, '1-1'), JPEG);
      const res = await request(app).post(DONE_PATH).set(BEARER).send(stillDoneBody({ booking_id: PLAIN.id }));
      expect(res.status).toBe(404);
      expect(objects.countCalls('head')).toBe(0);
    });
  });

  describe('the signed URL', () => {
    it('targets the attempt\'s recording prefix, signs image/jpeg, lives 300 s; the answer is exactly {put_url, headers}', async () => {
      const app = await bound();
      const res = await request(app).post(URL_PATH).set(BEARER).send(stillUrlBody({ episode: '1-12', bytes: 4321 }));
      expect(res.status).toBe(200);
      expect(Object.keys(res.body)).toEqual(['put_url', 'headers']);
      expect(res.body.headers).toEqual({ 'content-type': 'image/jpeg' });
      expect(res.headers['cache-control']).toBe('no-store');
      const parsed = parseMemoryUrl(res.body.put_url)!;
      expect(parsed.op).toBe('put');
      expect(parsed.key).toBe(`r1/${STAFF.roundId}/${STAFF.sessionId}/integrity/presence-1-12.jpg`);
      expect(parsed.contentType).toBe('image/jpeg');
      expect(R1_INTEGRITY_STILL_URL_TTL_SEC).toBe(300);
      expect(parsed.expiresAtSec).toBe(Math.floor(NOW / 1000) + 300);
    });

    it('the declared size and hash are checked in the body only: the URL itself carries no size or hash limit (verified at still-done)', async () => {
      const app = await bound();
      const res = await request(app).post(URL_PATH).set(BEARER).send(stillUrlBody({ bytes: 10 }));
      const url = new URL(res.body.put_url);
      expect([...url.searchParams.keys()].sort()).toEqual(['x-mem-ct', 'x-mem-exp', 'x-mem-op']);
      // an upload bigger than declared is caught only by still-done (and removed there)
      objects.putObject(stillKey(STAFF, '1-1'), new Uint8Array(307_201).fill(0xff));
      const done = await request(app).post(DONE_PATH).set(BEARER).send(stillDoneBody());
      expect(done.body).toEqual({ error: 'invalid_request', field: 'episode' });
      expect(objects.has(stillKey(STAFF, '1-1'))).toBe(false);
    });

    it('a presign failure is 503 storage_unavailable with the closed log presence_still_presign', async () => {
      const app = await bound();
      objects.failNext('presignPut', 'unavailable');
      const res = await request(app).post(URL_PATH).set(BEARER).send(stillUrlBody());
      expect(res.status).toBe(503);
      expect(res.body).toEqual({ error: 'storage_unavailable' });
      expect(log.error).toHaveBeenCalledWith({ error_category: 'r1_integrity_route_error', error_type: 'presence_still_presign' });
    });
  });

  describe('one still per episode and the cap', () => {
    it('a second request for the same episode is answered again (200) for the SAME key: one object per episode, overwritten, never two', async () => {
      const app = await bound();
      const a = await request(app).post(URL_PATH).set(BEARER).send(stillUrlBody());
      const b = await request(app).post(URL_PATH).set(BEARER).send(stillUrlBody({ bytes: 2000, sha256: 'b'.repeat(64) }));
      expect([a.status, b.status]).toEqual([200, 200]);
      expect(parseMemoryUrl(a.body.put_url)!.key).toBe(parseMemoryUrl(b.body.put_url)!.key);
    });

    it('200 distinct episodes per booking and epoch, the 201st is 409 cap_reached, a known one is still allowed, a new epoch starts again', async () => {
      const app = await bound();
      expect(R1_LEXY_PRESENCE_STILL_CAP).toBe(200);
      for (let i = 1; i <= 200; i += 1) {
        expect((await request(app).post(URL_PATH).set(BEARER).send(stillUrlBody({ episode: `1-${i}` }))).status).toBe(200);
      }
      const over = await request(app).post(URL_PATH).set(BEARER).send(stillUrlBody({ episode: '1-201' }));
      expect(over.status).toBe(409);
      expect(over.body).toEqual({ error: 'cap_reached' });
      expect((await request(app).post(URL_PATH).set(BEARER).send(stillUrlBody({ episode: '1-200' }))).status).toBe(200);
      // a new socket epoch has its own 200
      await bindNew(app, STAFF.id);
      expect((await request(app).post(URL_PATH).set(BEARER).send(stillUrlBody({ epoch: 2, episode: '2-1' }))).status).toBe(200);
      expect(objects.countCalls('presignPut')).toBe(202);
    }, 120_000);

    it('the cap is per API machine, in memory: two machines allow 400 distinct stills for one booking and epoch', async () => {
      const a = router();
      const b = router();
      await bindNew(a, STAFF.id);
      for (let i = 1; i <= 200; i += 1) await request(a).post(URL_PATH).set(BEARER).send(stillUrlBody({ episode: `1-${i}` }));
      expect((await request(a).post(URL_PATH).set(BEARER).send(stillUrlBody({ episode: '1-201' }))).body).toEqual({ error: 'cap_reached' });
      let more = 0;
      for (let i = 201; i <= 400; i += 1) {
        if ((await request(b).post(URL_PATH).set(BEARER).send(stillUrlBody({ episode: `1-${i}` }))).status === 200) more += 1;
      }
      expect(more).toBe(200);
      expect((await request(b).post(URL_PATH).set(BEARER).send(stillUrlBody({ episode: '1-401' }))).body).toEqual({ error: 'cap_reached' });
      // and a restarted machine (a new router) starts from zero
      const c = router();
      expect((await request(c).post(URL_PATH).set(BEARER).send(stillUrlBody({ episode: '1-999' }))).status).toBe(200);
    }, 120_000);

    it('the cap cache holds 512 (booking, epoch) entries and evicts the oldest-inserted: past that, an earlier booking counts from zero again', async () => {
      const app = await bound();
      for (let i = 1; i <= 200; i += 1) await request(app).post(URL_PATH).set(BEARER).send(stillUrlBody({ episode: `1-${i}` }));
      expect((await request(app).post(URL_PATH).set(BEARER).send(stillUrlBody({ episode: '1-201' }))).body).toEqual({ error: 'cap_reached' });
      for (let i = 0; i < 512; i += 1) {
        const tail = String(i).padStart(12, '0');
        const other = liveBooking({
          id: `7e100000-0000-4000-8000-${tail}`, sessionId: `7e200000-0000-4000-8000-${tail}`, roundId: `7e300000-0000-4000-8000-${tail}`, staffTrial: true,
        });
        fake.bookings.set(other.id, other);
        fake.bindings.set(other.id, { epoch: 1, recallBotId: other.recallBotId! });
        fake.recordings.set(other.sessionId!, { status: 'ready', deleteRequested: false, bucket: BUCKET, prefix: prefixOf(other) });
        expect((await request(app).post(URL_PATH).set(BEARER).send(stillUrlBody({ booking_id: other.id }))).status).toBe(200);
      }
      // STAFF's entry was the oldest: evicted, so its 201st distinct episode is now presigned
      expect((await request(app).post(URL_PATH).set(BEARER).send(stillUrlBody({ episode: '1-201' }))).status).toBe(200);
    }, 180_000);

    it('an episode refused nowhere else is counted even when its presign then fails', async () => {
      const app = await bound();
      for (let i = 1; i <= 199; i += 1) await request(app).post(URL_PATH).set(BEARER).send(stillUrlBody({ episode: `1-${i}` }));
      objects.failNext('presignPut', 'unavailable');
      expect((await request(app).post(URL_PATH).set(BEARER).send(stillUrlBody({ episode: '1-200' }))).status).toBe(503);
      expect((await request(app).post(URL_PATH).set(BEARER).send(stillUrlBody({ episode: '1-201' }))).body).toEqual({ error: 'cap_reached' });
      expect((await request(app).post(URL_PATH).set(BEARER).send(stillUrlBody({ episode: '1-200' }))).status).toBe(200);
    }, 120_000);
  });

  describe('still-done', () => {
    it('a good JPEG is 200 {ok:true} and left in place; nothing is written to any table', async () => {
      const app = await bound();
      await request(app).post(URL_PATH).set(BEARER).send(stillUrlBody());
      objects.putObject(stillKey(STAFF, '1-1'), JPEG, 'image/jpeg');
      fake.calls.length = 0;
      const res = await request(app).post(DONE_PATH).set(BEARER).send(stillDoneBody());
      expect(res.body).toEqual({ ok: true });
      expect(objects.has(stillKey(STAFF, '1-1'))).toBe(true);
      expect([...new Set(fake.calls)].sort()).toEqual(['binding', 'booking', 'recording']);
      expect(db.touched).toEqual([]);
    });

    it('an episode never requested: missing is 400 field episode (nothing removed); an object put there anyway is accepted', async () => {
      const app = await bound();
      const res = await request(app).post(DONE_PATH).set(BEARER).send(stillDoneBody({ episode: '1-77' }));
      expect(res.body).toEqual({ error: 'invalid_request', field: 'episode' });
      expect(objects.countCalls('remove')).toBe(0);
      objects.putObject(stillKey(STAFF, '1-77'), JPEG);
      expect((await request(app).post(DONE_PATH).set(BEARER).send(stillDoneBody({ episode: '1-77' }))).body).toEqual({ ok: true });
    });

    it.each<[string, Uint8Array]>([
      ['not a JPEG', new Uint8Array([0x89, 0x50, 0x4e, 0x47])],
      ['empty', new Uint8Array(0)],
      ['two bytes of the marker', new Uint8Array([0xff, 0xd8])],
      ['over 300 kB', (() => { const b = new Uint8Array(307_201); b.set([0xff, 0xd8, 0xff]); return b; })()],
    ])('a bad still (%s) is removed and answered 400 field episode', async (_name, data) => {
      const app = await bound();
      objects.putObject(stillKey(STAFF, '1-1'), data);
      const res = await request(app).post(DONE_PATH).set(BEARER).send(stillDoneBody());
      expect(res.body).toEqual({ error: 'invalid_request', field: 'episode' });
      expect(objects.has(stillKey(STAFF, '1-1'))).toBe(false);
    });

    it('exactly 307200 bytes starting FF D8 FF passes', async () => {
      const app = await bound();
      const data = new Uint8Array(307_200);
      data.set([0xff, 0xd8, 0xff]);
      objects.putObject(stillKey(STAFF, '1-1'), data);
      expect((await request(app).post(DONE_PATH).set(BEARER).send(stillDoneBody())).body).toEqual({ ok: true });
    });

    it('erased (or no recording) meanwhile: 409 and the uploaded still is removed; a failed removal logs presence_still_remove', async () => {
      const app = await bound();
      for (const [arrange, error] of [
        [() => fake.recordings.set(STAFF.sessionId!, { status: 'ready', deleteRequested: true, bucket: BUCKET, prefix: prefixOf(STAFF) }), 'erased'],
        [() => fake.recordings.set(STAFF.sessionId!, { status: 'deleted', deleteRequested: false, bucket: BUCKET, prefix: prefixOf(STAFF) }), 'erased'],
        [() => fake.recordings.delete(STAFF.sessionId!), 'no_recording'],
      ] as Array<[() => void, string]>) {
        fake.recordings.set(STAFF.sessionId!, { status: 'ready', deleteRequested: false, bucket: BUCKET, prefix: prefixOf(STAFF) });
        objects.putObject(stillKey(STAFF, '1-1'), JPEG);
        arrange();
        const res = await request(app).post(DONE_PATH).set(BEARER).send(stillDoneBody());
        expect(res.status).toBe(409);
        expect(res.body).toEqual({ error });
        expect(objects.has(stillKey(STAFF, '1-1'))).toBe(false);
      }
      fake.recordings.set(STAFF.sessionId!, { status: 'ready', deleteRequested: true, bucket: BUCKET, prefix: prefixOf(STAFF) });
      objects.putObject(stillKey(STAFF, '1-1'), JPEG);
      objects.failNext('remove', 'unavailable');
      const res = await request(app).post(DONE_PATH).set(BEARER).send(stillDoneBody());
      expect(res.body).toEqual({ error: 'erased' });
      expect(log.warn).toHaveBeenCalledWith({ error_category: 'r1_integrity_route_error', error_type: 'presence_still_remove' });
    });
  });

  describe('privacy and storage', () => {
    it('every key ever touched is r1/<uuid>/<uuid>/integrity/presence-<digits>-<digits>.jpg: no name, email or free text', async () => {
      const named = liveBooking({
        id: '7e000000-0000-4000-8000-00000000c001', staffTrial: true,
        sessionId: '7e000000-0000-4000-8000-00000000c003', roundId: '7e000000-0000-4000-8000-00000000c004',
      });
      fake.bookings.set(named.id, named);
      fake.recordings.set(named.sessionId!, { status: 'ready', deleteRequested: false, bucket: BUCKET, prefix: prefixOf(named) });
      const app = router();
      await bindNew(app, named.id);
      for (const episode of ['1-1', '999999-999999', '000000-0']) {
        await request(app).post(URL_PATH).set(BEARER).send(stillUrlBody({ booking_id: named.id, episode }));
        objects.putObject(stillKey(named, episode), JPEG);
        await request(app).post(DONE_PATH).set(BEARER).send(stillDoneBody({ booking_id: named.id, episode }));
      }
      const keys = objects.calls.flatMap((c) => [c.key, ...(c.keys ?? [])]).filter((k): k is string => typeof k === 'string');
      expect(keys.length).toBeGreaterThan(0);
      for (const key of keys) {
        expect(key).toMatch(/^r1\/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\/integrity\/presence-[0-9]{1,6}-[0-9]{1,6}\.jpg$/);
        expect(key).not.toMatch(/@|jane|candidate/i);
      }
    });

    it('logs carry closed words only: never the URL, the key, the booking, session or round id', async () => {
      const app = await bound();
      await request(app).post(URL_PATH).set(BEARER).send(stillUrlBody());
      objects.failNext('presignPut', 'unavailable');
      await request(app).post(URL_PATH).set(BEARER).send(stillUrlBody({ episode: '1-2' }));
      fake.recordings.set(STAFF.sessionId!, { status: 'ready', deleteRequested: true, bucket: BUCKET, prefix: prefixOf(STAFF) });
      objects.failNext('remove', 'unavailable');
      await request(app).post(DONE_PATH).set(BEARER).send(stillDoneBody());
      const entries = allLogs();
      expect(entries.length).toBeGreaterThan(0);
      for (const entry of entries) {
        expect(Object.keys(entry).every((k) => k === 'error_category' || k === 'error_type')).toBe(true);
        for (const value of Object.values(entry)) expect(String(value)).toMatch(/^[a-z][a-z0-9_]{0,63}$/);
      }
      const text = JSON.stringify(entries);
      for (const secret of [STAFF.id, STAFF.sessionId!, STAFF.roundId!, 'presence-1', 'memory.invalid', 'x-mem', SECRET]) expect(text).not.toContain(secret);
    });

    it('nothing here writes to a table (the scoring reads tables only): store reads only, no database client', async () => {
      const app = await bound();
      fake.calls.length = 0;
      for (let i = 1; i <= 3; i += 1) {
        await request(app).post(URL_PATH).set(BEARER).send(stillUrlBody({ episode: `1-${i}` }));
        objects.putObject(stillKey(STAFF, `1-${i}`), i === 2 ? new Uint8Array([1, 2, 3]) : JPEG);
        await request(app).post(DONE_PATH).set(BEARER).send(stillDoneBody({ episode: `1-${i}` }));
      }
      expect([...new Set(fake.calls)].sort()).toEqual(['binding', 'booking', 'recording']);
      expect(fake.flags).toEqual([]);
      expect(fake.interventions).toEqual([]);
      expect(db.touched).toEqual([]);
    });
  });

  describe('the erase', () => {
    it('the erase routine (purgePrefix, used by eraseRecording and the purge outbox) removes every presence still with the recording', async () => {
      const app = await bound();
      for (const episode of ['1-1', '1-2', '1-3']) objects.putObject(stillKey(STAFF, episode), JPEG);
      objects.putObject(`${prefixOf(STAFF)}stream.mp4`, 'video');
      objects.putObject(`${prefixOf(STAFF)}integrity/flag-1.jpg`, JPEG);
      objects.putObject(stillKey(PLAIN, '1-1'), JPEG); // another attempt: kept
      const result = await purgePrefix(objects, prefixOf(STAFF));
      expect(result.objects).toBe(5);
      expect(objects.objectKeys()).toEqual([stillKey(PLAIN, '1-1')]);
      // and once the row is a tombstone, no new still can be asked for
      fake.recordings.set(STAFF.sessionId!, { status: 'deleted', deleteRequested: true, bucket: BUCKET, prefix: prefixOf(STAFF) });
      expect((await request(app).post(URL_PATH).set(BEARER).send(stillUrlBody({ episode: '1-4' }))).body).toEqual({ error: 'erased' });
    });
  });
});

// ── 6. phone isolation ──────────────────────────────────────────────────────────────────────────

describe('6. phone isolation', () => {
  const SRC = fileURLToPath(new URL('../', import.meta.url));
  // Every implementation file changed by 37d7507f, 108fe90b and e6682de1.
  const CHANGED = [
    'lib/r1/meet/integrity/rules.ts',
    'lib/r1/meet/integrity/switch.ts',
    'lib/r1/meet/integrity/wire.ts',
    'lib/r1/meet/media-ports.ts',
    'routes/r1-integrity.ts',
    'routes/r1-integrity-utterances.ts',
    'services/r1-assessment.ts',
    'app.ts',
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
      ...source.matchAll(/\bexport\s+\*\s+from\s+['"]([^'"]+)['"]/g),
    ].map((m) => m[1]!);
    return specs.map((spec) => resolve(file, spec)).filter((f): f is string => f !== null);
  }

  const lib = path.join(SRC, 'lib');
  const integrations = path.join(SRC, 'integrations');
  const routes = path.join(SRC, 'routes');
  const roots = [
    ...['phone-runtime', 'phone-canary1', 'phone-screening'].flatMap((d) => (existsSync(path.join(lib, d)) ? files(path.join(lib, d)) : [])),
    ...readdirSync(lib).filter((n) => /^(candidate-)?phone[a-z0-9-]*\.ts$/.test(n)).map((n) => path.join(lib, n)),
    ...readdirSync(integrations, { withFileTypes: true })
      .filter((e) => e.isDirectory() && /phone/.test(e.name))
      .flatMap((e) => files(path.join(integrations, e.name))),
    ...readdirSync(routes).filter((n) => /phone.*\.ts$/.test(n) && !n.endsWith('.test.ts')).map((n) => path.join(routes, n)),
  ];

  it('finds the phone modules', () => {
    expect(roots.length).toBeGreaterThan(20);
    expect(roots).toContain(path.join(routes, 'phone.ts'));
    for (const f of CHANGED) expect(existsSync(f), f).toBe(true);
  });

  it('no phone module imports, directly or through any chain, a file these commits changed', () => {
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
    expect(CHANGED.filter((f) => seen.has(f)).map((f) => seen.get(f))).toEqual([]);
    expect(seen.size).toBeGreaterThan(roots.length);
  });
});
