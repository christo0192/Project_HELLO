/**
 * Lexy identity speaks, packet A0 (API), tested independently of its builder. Specification:
 * C:/tmp/lexy-vision/identity-speaks/design-v2.md, section 0 (the contract) and packet A0 (rules P3,
 * P8, P9 and its test list items 1-6, 12-14). Trust the design, not the code: every expected value
 * below is typed in from the design.
 *
 *  1. The three switches (`R1_LEXY_IDENTITY_FACE`, `_VOICE`, `_LIPS`; off|log|staff|on, default off),
 *     their invalid-word alert and the per-booking modes (`r1LexyIdentityModes`).
 *  2. The bind: byte-identical with every mode off; the code-only `identity` block otherwise.
 *  3. A stored `integrity_rules` row written before this change still parses with no alert.
 *  4. POST /presence: dropped while off; strict while on, whatever the face mode; a malformed
 *     identity answers 200 and the presence (with today's face-missing fields) still goes out.
 *  5. The relayed packet's worst case: at most 512 bytes; the identity at most 160 (220 with modes).
 *  6. POST /health `identity_stats`: strict, 4 KB as stored, 400 field `identity_stats`.
 *  7. The environment contract and the OpenAPI route count.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';
import express from 'express';
import request from 'supertest';
import { readFileSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

// The real database client must never be reached by these routes.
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
  createR1LexyPresenceRelay,
  r1LexyPresencePacket,
  type R1LexyPresence,
  type R1LexyPresenceRelay,
  type R1LexyPresenceRoomClient,
} from '../lib/r1/meet/media-ports.js';
import {
  r1LexyIdentityFaceSwitch,
  r1LexyIdentityLipsSwitch,
  r1LexyIdentityModes,
  r1LexyIdentityVoiceSwitch,
} from '../lib/r1/meet/integrity/switch.js';
import {
  R1_INTEGRITY_DEFAULT_RULES,
  R1_INTEGRITY_RULESET_VERSION,
  R1_INTEGRITY_SETTINGS_INVALID,
  R1_LEXY_IDENTITY_RULE,
  parseR1LexyIdentityRule,
  resolveR1IntegrityRules,
} from '../lib/r1/meet/integrity/rules.js';
import { R1_LEXY_PRESENCE_EPISODE, R1_LEXY_PRESENCE_MACHINE, r1IntegrityHealthSchema } from '../lib/r1/meet/integrity/wire.js';
import { MemoryR1ObjectStore } from '../lib/r1/recording/memory-store.js';
import type { LiveKitEndpoint } from '../lib/livekit-endpoints.js';
import type { R1RecordingConfig } from '../lib/r1/recording/config.js';

const here = path.dirname(fileURLToPath(import.meta.url));
const repo = path.resolve(here, '../../../..');
const SECRET = 'q'.repeat(48);
const BEARER = { Authorization: `Bearer ${SECRET}` };
const NOW = Date.parse('2026-12-18T10:45:00.000Z');
const BUCKET = 'ik-r1-recordings';
const PLAIN = liveBooking({
  id: '7a000000-0000-4000-8000-00000000a001',
  sessionId: '7a000000-0000-4000-8000-00000000a003',
  roundId: '7a000000-0000-4000-8000-00000000a004',
});
const STAFF = liveBooking({
  id: '7a000000-0000-4000-8000-00000000b001',
  sessionId: '7a000000-0000-4000-8000-00000000b003',
  roundId: '7a000000-0000-4000-8000-00000000b004',
  staffTrial: true,
});
const ENDPOINT = { url: 'wss://lk.example.test', apiKey: 'k', apiSecret: 's', target: 'r1' } as LiveKitEndpoint;
const ENABLED = { enabled: true, status: 'enabled', s3: { bucket: BUCKET } } as unknown as R1RecordingConfig;

/** Section 4 of the design (the thresholds table), typed in: the code-only identity rule. */
const SECTION_4 = {
  lip_window_s: 10, lip_min_voiced_s: 6, lip_max_ratio: 0.1, lip_min_coverage: 0.5, lip_min_face_px: 120,
  lip_clear_voiced_s: 4, lip_clear_ratio: 0.35, face_slot_ms: 3000, face_enrol_slot_ms: 5000, face_sim: 0.3,
  face_bad: 3, face_clear: 2, voice_sim: 0.3, voice_min_net_s: 9, voice_bad_share: 0.6, voice_min_checks: 4,
  voice_corr_checks: 3, voice_corr_bad: 2, voice_clear_net_s: 6, voice_clear_share: 0.8, enrol_lock_s: 20,
  enrol_min_s: 12, enrol_min_windows: 8, enrol_trim: 0.15, enrol_lip_ratio: 0.4, enrol_lip_coverage: 0.6,
  enrol_late_s: 240, adapt_net_s: 9, adapt_max: 2, settle_cap_ms: 3000, max_window_span_ms: 4500,
};

/** Contract 0.1, typed in. */
const IDENTITY_KEYS = ['v', 'face', 'voice', 'lips', 'tmpl', 'fe', 've', 'le', 'vn', 'ln'];
const VALID_IDENTITY = { v: 1, face: 'ok', voice: 'enrolling', lips: 'still', tmpl: 'collecting', fe: 0, ve: 2, le: 3, vn: 0, ln: 7 };
const WORST_IDENTITY = { v: 1, face: 'mismatch', voice: 'enrolling', lips: 'unknown', tmpl: 'collecting', fe: 999_999, ve: 999_999, le: 999_999, vn: 65_535, ln: 65_535 };

type Log = { info: ReturnType<typeof vi.fn>; warn: ReturnType<typeof vi.fn>; error: ReturnType<typeof vi.fn> };

let fake: FakeIntegrity;
let env: NodeJS.ProcessEnv;
let log: Log;
let relay: { relay: ReturnType<typeof vi.fn> };

function router(options: { presenceRelay?: R1LexyPresenceRelay } = {}) {
  const server = express();
  server.use('/v1', express.json({ limit: '64kb' }), createR1IntegrityInternalRouter({
    store: fake.store,
    push: vi.fn(async () => 'ok' as const) as never,
    participantEvents: async () => [],
    env,
    now: () => NOW,
    log: log as never,
    workerAuth: (_req, res) => { res.status(403).end(); },
    recordingConfig: () => ENABLED,
    objectStore: () => new MemoryR1ObjectStore({ bucket: BUCKET, now: () => NOW }),
    jobs: createFakeJobs(fake).store,
    pin: async () => undefined,
    presenceRelay: options.presenceRelay ?? (relay as unknown as R1LexyPresenceRelay),
  }));
  return server;
}

interface EnvValues { meet?: string; camera?: string; face?: string; idFace?: string; idVoice?: string; idLips?: string }
function setEnv(values: EnvValues): void {
  for (const key of Object.keys(env)) delete env[key];
  if (values.meet !== undefined) env.R1_MEET_INTEGRITY = values.meet;
  if (values.camera !== undefined) env.R1_LEXY_CAMERA_TRUTH = values.camera;
  if (values.face !== undefined) env.R1_LEXY_FACE_EVERY_TIME = values.face;
  if (values.idFace !== undefined) env.R1_LEXY_IDENTITY_FACE = values.idFace;
  if (values.idVoice !== undefined) env.R1_LEXY_IDENTITY_VOICE = values.idVoice;
  if (values.idLips !== undefined) env.R1_LEXY_IDENTITY_LIPS = values.idLips;
  env.R1_INTEGRITY_SERVICE_SECRET = SECRET;
}

const presenceBody = (overrides: Record<string, unknown> = {}): Record<string, unknown> => ({
  booking_id: PLAIN.id, epoch: 1, seq: 1, face: 'absent', faces: 0, video: 'on', why: 'ok', absent_ms: 1400, ...overrides,
});
const bindNew = (app: express.Express, bookingId: string) =>
  request(app).post('/v1/bind').set(BEARER).send({ booking_id: bookingId, new_socket: true });
const rebind = (app: express.Express, bookingId: string) =>
  request(app).post('/v1/bind').set(BEARER).send({ booking_id: bookingId, epoch: fake.bindings.get(bookingId)?.epoch ?? 1 });

const allLogs = (): Record<string, unknown>[] =>
  [...log.info.mock.calls, ...log.warn.mock.calls, ...log.error.mock.calls].map((c) => c[0] as Record<string, unknown>);
const categoryCount = (category: string): number => allLogs().filter((entry) => entry.error_category === category).length;

/** A real relay over a fake room: the bytes the agent would receive. */
function realRelay() {
  const sent: Uint8Array[] = [];
  const rooms = {
    listParticipants: vi.fn(async () => [{ identity: 'agent-AJ_1', kind: 4 }]),
    sendData: vi.fn(async (_room: string, data: Uint8Array) => { sent.push(data); }),
  };
  const presenceRelay = createR1LexyPresenceRelay({ now: () => NOW, endpoint: () => ENDPOINT, rooms: () => rooms as unknown as R1LexyPresenceRoomClient });
  return { sent, presenceRelay, last: () => JSON.parse(new TextDecoder().decode(sent.at(-1))) as Record<string, unknown>, text: (i: number) => new TextDecoder().decode(sent[i]) };
}

beforeEach(() => {
  fake = createFakeIntegrity();
  fake.bookings.set(PLAIN.id, PLAIN);
  fake.bookings.set(STAFF.id, STAFF);
  env = {};
  setEnv({ meet: 'on', camera: 'on' });
  log = { info: vi.fn(), warn: vi.fn(), error: vi.fn() };
  relay = { relay: vi.fn(async () => 'relayed') };
  db.touched.length = 0;
});

// ── 1. switches and modes ───────────────────────────────────────────────────────────────────────

describe('1. the three switches and the per-booking modes (A0 test 1, 2; contract 0.6)', () => {
  const readers = [
    ['R1_LEXY_IDENTITY_FACE', r1LexyIdentityFaceSwitch],
    ['R1_LEXY_IDENTITY_VOICE', r1LexyIdentityVoiceSwitch],
    ['R1_LEXY_IDENTITY_LIPS', r1LexyIdentityLipsSwitch],
  ] as const;

  for (const [name, reader] of readers) {
    it(`${name}: the four words in any case with whitespace; blank and unset are off; anything else off + invalid; never throws`, () => {
      const cases: Array<[unknown, string, boolean]> = [
        [undefined, 'off', false], ['', 'off', false], ['   ', 'off', false], ['\t\n', 'off', false],
        ['off', 'off', false], ['OFF', 'off', false], [' Off ', 'off', false],
        ['log', 'log', false], ['LOG', 'log', false], ['  lOg\n', 'log', false],
        ['staff', 'staff', false], ['Staff', 'staff', false], [' STAFF ', 'staff', false],
        ['on', 'on', false], ['ON', 'on', false], ['\ton ', 'on', false],
        ['say', 'off', true], ['true', 'off', true], ['1', 'off', true], ['yes', 'off', true], ['logs', 'off', true],
        ['on log', 'off', true], ['observe', 'off', true], ['0', 'off', true], ['enabled', 'off', true],
        [5, 'off', true], [true, 'off', true], [{}, 'off', true],
      ];
      for (const [value, setting, invalid] of cases) {
        const source = (value === undefined ? {} : { [name]: value }) as NodeJS.ProcessEnv;
        expect(reader(source), `${name}=${JSON.stringify(value)}`).toEqual({ setting, invalid });
      }
      // the other two variables never leak into this one
      const others = Object.fromEntries(readers.filter(([n]) => n !== name).map(([n]) => [n, 'on'])) as NodeJS.ProcessEnv;
      expect(reader(others)).toEqual({ setting: 'off', invalid: false });
      const hostile = new Proxy({}, { get() { throw new Error('no'); } }) as NodeJS.ProcessEnv;
      expect(() => reader(hostile)).not.toThrow();
      expect(reader(hostile).setting).toBe('off');
    });
  }

  it('the default (nothing set) is off for all three, with no alert', () => {
    const alerts: string[] = [];
    expect(r1LexyIdentityModes(true, true, { source: {}, onInvalid: (c) => alerts.push(c) })).toEqual({ face: 'off', voice: 'off', lips: 'off' });
    expect(r1LexyIdentityModes(false, true, { source: {}, onInvalid: (c) => alerts.push(c) })).toEqual({ face: 'off', voice: 'off', lips: 'off' });
    expect(alerts).toEqual([]);
  });

  it('log = log everywhere; on = say everywhere; staff = say on a staff trial and off on any other booking', () => {
    for (const staff of [false, true]) {
      const source = { R1_LEXY_IDENTITY_FACE: 'log', R1_LEXY_IDENTITY_VOICE: 'on', R1_LEXY_IDENTITY_LIPS: 'staff' };
      expect(r1LexyIdentityModes(staff, true, { source })).toEqual({ face: 'log', voice: 'say', lips: staff ? 'say' : 'off' });
    }
  });

  it('every mode is off whenever the camera truth is not effective or the integrity mode is off; observe counts', () => {
    const source = { R1_LEXY_IDENTITY_FACE: 'on', R1_LEXY_IDENTITY_VOICE: 'log', R1_LEXY_IDENTITY_LIPS: 'staff' };
    for (const staff of [false, true]) {
      expect(r1LexyIdentityModes(staff, false, { source })).toEqual({ face: 'off', voice: 'off', lips: 'off' });
      expect(r1LexyIdentityModes(staff, true, { source, integrityMode: 'off' })).toEqual({ face: 'off', voice: 'off', lips: 'off' });
      expect(r1LexyIdentityModes(staff, false, { source, integrityMode: 'observe' })).toEqual({ face: 'off', voice: 'off', lips: 'off' });
      expect(r1LexyIdentityModes(staff, true, { source, integrityMode: 'observe' })).toEqual({ face: 'say', voice: 'log', lips: staff ? 'say' : 'off' });
      expect(r1LexyIdentityModes(staff, true, { source, integrityMode: 'on' })).toEqual({ face: 'say', voice: 'log', lips: staff ? 'say' : 'off' });
    }
  });

  it('an invalid word is off plus exactly one closed alert per read, per switch; the value is never in the alert', () => {
    const alerts: string[] = [];
    const source = { R1_LEXY_IDENTITY_FACE: 'garbage', R1_LEXY_IDENTITY_VOICE: 'on', R1_LEXY_IDENTITY_LIPS: 'Quokka' };
    const modes = r1LexyIdentityModes(false, true, { source, onInvalid: (c) => alerts.push(c) });
    expect(modes).toEqual({ face: 'off', voice: 'say', lips: 'off' });
    expect(alerts.sort()).toEqual(['r1_lexy_identity_face_invalid', 'r1_lexy_identity_lips_invalid']);
    r1LexyIdentityModes(false, true, { source, onInvalid: (c) => alerts.push(c) });
    expect(alerts).toHaveLength(4); // once per read, never cached
    for (const alert of alerts) expect(alert).toMatch(/^r1_[a-z0-9_]+$/);
    expect(alerts.join()).not.toMatch(/garbage|quokka/i);
    // an alert sink that throws never breaks the read
    expect(() => r1LexyIdentityModes(false, true, { source, onInvalid: () => { throw new Error('x'); } })).not.toThrow();
  });
});

// ── 2. the bind ─────────────────────────────────────────────────────────────────────────────────

describe('2. the bind (A0 rule P9, test 3; contract 0.3)', () => {
  it('every way of being off answers the exact bytes of a bind with no identity variable at all', async () => {
    for (const booking of [PLAIN, STAFF]) {
      for (const face of [undefined, 'on']) {
        setEnv({ meet: 'on', camera: 'on', face });
        const app = router();
        await bindNew(app, booking.id);
        const reference = (await rebind(app, booking.id)).text;
        expect(JSON.parse(reference)).not.toHaveProperty('identity');
        const offs: EnvValues[] = [
          { idFace: '', idVoice: ' ', idLips: 'OFF' },
          { idFace: 'off', idVoice: 'off', idLips: 'off' },
          { idFace: 'garbage', idVoice: 'garbage', idLips: 'garbage' },
          ...(booking.staffTrial ? [] : [{ idFace: 'staff', idVoice: 'staff', idLips: 'staff' }]),
        ];
        for (const values of offs) {
          setEnv({ meet: 'on', camera: 'on', face, ...values });
          const off = await rebind(app, booking.id);
          expect(off.status).toBe(200);
          expect(off.text, JSON.stringify(values)).toBe(reference);
        }
        // the camera truth off (or staff on an ordinary booking) keeps the block out whatever the identity words
        for (const camera of ['off', ...(booking.staffTrial ? [] : ['staff'])]) {
          setEnv({ meet: 'on', camera, face, idFace: 'on', idVoice: 'on', idLips: 'on' });
          const noCamera = await rebind(app, booking.id);
          setEnv({ meet: 'on', camera, face });
          const noCameraReference = await rebind(app, booking.id);
          expect(noCamera.text, camera).toBe(noCameraReference.text);
          expect(noCamera.body).not.toHaveProperty('identity');
        }
      }
    }
  });

  it('with a mode on, the bind carries identity {v, face, voice, lips, rule} and is otherwise the off answer, byte for byte', async () => {
    setEnv({ meet: 'on', camera: 'on', idFace: 'log', idVoice: 'on', idLips: 'staff' });
    const app = router();
    await bindNew(app, PLAIN.id);
    const on = await rebind(app, PLAIN.id);
    expect(on.status).toBe(200);
    const block = on.body.identity as Record<string, unknown>;
    expect(Object.keys(block).sort()).toEqual(['face', 'lips', 'rule', 'v', 'voice']);
    expect(block).toMatchObject({ v: 1, face: 'log', voice: 'say', lips: 'off' });
    const rule = block.rule as Record<string, unknown>;
    expect(Object.keys(rule).sort()).toEqual(Object.keys(R1_LEXY_IDENTITY_RULE).sort());
    expect(rule).toEqual({ ...R1_LEXY_IDENTITY_RULE });
    for (const [key, value] of Object.entries(rule)) expect(typeof value, key).toBe('number');
    expect(on.body.ruleset_version).toBe('r1-integrity-v1');
    // removing the block leaves the off answer exactly
    const { identity: _identity, ...rest } = on.body as Record<string, unknown>;
    setEnv({ meet: 'on', camera: 'on' });
    const off = await rebind(app, PLAIN.id);
    expect(JSON.stringify(rest)).toBe(off.text);
    // the staff trial gets lips say
    setEnv({ meet: 'on', camera: 'on', idFace: 'log', idVoice: 'on', idLips: 'staff' });
    await bindNew(app, STAFF.id);
    expect((await rebind(app, STAFF.id)).body.identity).toMatchObject({ v: 1, face: 'log', voice: 'say', lips: 'say' });
    // observe counts as an effective integrity mode
    setEnv({ meet: 'observe', camera: 'on', idLips: 'log' });
    expect((await rebind(app, PLAIN.id)).body.identity).toMatchObject({ face: 'off', voice: 'off', lips: 'log' });
  });

  it('the rule is the design\'s section 4, frozen, within its own bounds, a copy per answer; rules and ruleset are unchanged', async () => {
    expect({ ...R1_LEXY_IDENTITY_RULE }).toEqual(SECTION_4);
    expect(Object.isFrozen(R1_LEXY_IDENTITY_RULE)).toBe(true);
    expect(() => { (R1_LEXY_IDENTITY_RULE as { face_sim: number }).face_sim = 0.9; }).toThrow(TypeError);
    expect(parseR1LexyIdentityRule({ ...R1_LEXY_IDENTITY_RULE })).toEqual(SECTION_4);
    expect(R1_INTEGRITY_RULESET_VERSION).toBe('r1-integrity-v1');
    setEnv({ meet: 'on', camera: 'on', idFace: 'on' });
    const app = router();
    const first = await bindNew(app, PLAIN.id);
    first.body.identity.rule.face_sim = 0.99;
    const answers = new Set<string>();
    for (const values of [{}, { idFace: 'on' }, { idVoice: 'log', idLips: 'on' }] as EnvValues[]) {
      setEnv({ meet: 'on', camera: 'on', ...values });
      const res = await rebind(app, PLAIN.id);
      answers.add(JSON.stringify({ rules: res.body.rules, ruleset_version: res.body.ruleset_version }));
      if (res.body.identity) expect(res.body.identity.rule.face_sim).toBe(0.3);
    }
    expect(answers.size).toBe(1);
  });

  it('code-only: no stored settings document and no environment variable changes the block; the bind reads nothing more', async () => {
    setEnv({ meet: 'on', camera: 'on', idFace: 'on', idVoice: 'on', idLips: 'on' });
    const app = router();
    await bindNew(app, PLAIN.id);
    const reference = (await rebind(app, PLAIN.id)).body.identity;
    for (const doc of [null, { identity: { face_sim: 0.9 } }, { voice_mismatch: { thresholds: { sim: 0.9 } } }, 'garbage']) {
      fake.storedRules = doc;
      Object.assign(env, { R1_LEXY_IDENTITY_RULE: '{"face_sim":0.9}', R1_LEXY_IDENTITY_FACE_SIM: '0.9' });
      const res = await rebind(app, PLAIN.id);
      expect(res.status).toBe(200);
      expect(res.body.identity, JSON.stringify(doc)).toEqual(reference);
    }
    const rulesSource = readFileSync(path.join(repo, 'app/api/src/lib/r1/meet/integrity/rules.ts'), 'utf8');
    expect(rulesSource).not.toMatch(/process\.env/);
    // P9: no database read is added by the block (the same store calls with every mode on and off)
    fake.storedRules = null;
    const callsOf = async (values: EnvValues) => {
      setEnv({ meet: 'on', camera: 'on', ...values });
      const before = fake.calls.length;
      await rebind(app, PLAIN.id);
      return fake.calls.slice(before);
    };
    expect(await callsOf({ idFace: 'on', idVoice: 'on', idLips: 'on' })).toEqual(await callsOf({}));
    expect(db.touched).toEqual([]);
  });

  it('an invalid identity word raises its closed alert once per bind, never the value', async () => {
    setEnv({ meet: 'on', camera: 'on', idFace: 'garbage' });
    const app = router();
    await bindNew(app, PLAIN.id);
    expect(categoryCount('r1_lexy_identity_face_invalid')).toBe(1);
    await rebind(app, PLAIN.id);
    expect(categoryCount('r1_lexy_identity_face_invalid')).toBe(2);
    expect(categoryCount('r1_lexy_identity_voice_invalid')).toBe(0);
    expect(categoryCount('r1_lexy_identity_lips_invalid')).toBe(0);
    expect(JSON.stringify(allLogs())).not.toContain('garbage');
  });
});

// ── 3. a stored settings row of before ──────────────────────────────────────────────────────────

describe('3. a stored integrity_rules row written before this change still parses with no alert (A0 test 4)', () => {
  it('the default document and a tuned one resolve as before; the bind raises no settings alert with identity on', async () => {
    const tuned = { ...R1_INTEGRITY_DEFAULT_RULES, face_absent: { ...R1_INTEGRITY_DEFAULT_RULES.face_absent, thresholds: { ...R1_INTEGRITY_DEFAULT_RULES.face_absent.thresholds, absent_s: 6 } } };
    for (const doc of [null, R1_INTEGRITY_DEFAULT_RULES, tuned]) {
      expect(resolveR1IntegrityRules(doc).invalid, JSON.stringify(doc).slice(0, 40)).toBe('none');
      fake.storedRules = doc;
      setEnv({ meet: 'on', camera: 'on', idFace: 'log', idVoice: 'log', idLips: 'on' });
      const app = router();
      const res = await bindNew(app, PLAIN.id);
      expect(res.status).toBe(200);
      expect(res.body.identity).toBeDefined();
      expect(categoryCount(R1_INTEGRITY_SETTINGS_INVALID)).toBe(0);
    }
    expect(resolveR1IntegrityRules(tuned).rules.face_absent.thresholds.absent_s).toBe(6);
  });
});

// ── 4. POST /presence ───────────────────────────────────────────────────────────────────────────

describe('4. POST /presence (A0 rule P3, test 5; contract 0.2, 0.4)', () => {
  it('every mode off: any identity is accepted and dropped; the relayed bytes are exactly a post without it', async () => {
    const real = realRelay();
    for (const face of [undefined, 'on']) {
      for (const values of [{}, { idFace: 'off', idVoice: '', idLips: 'OFF' }, { idFace: 'garbage' }, { idLips: 'staff' }] as EnvValues[]) {
        setEnv({ meet: 'on', camera: 'on', face, ...values });
        const app = router({ presenceRelay: real.presenceRelay });
        const epoch = (await bindNew(app, PLAIN.id)).body.epoch as number;
        const reference = await request(app).post('/v1/presence').set(BEARER).send(presenceBody({ epoch, seq: 1 }));
        expect(reference.body).toEqual({ relayed: true });
        const referenceText = real.text(real.sent.length - 1);
        expect(JSON.parse(referenceText)).not.toHaveProperty('identity');
        const odd: unknown[] = [
          VALID_IDENTITY, WORST_IDENTITY, { ...VALID_IDENTITY, v: 2 }, { nested: { deep: true } }, 'text', 42, null, [], true,
          { ...VALID_IDENTITY, extra: 'x' }, 'x'.repeat(20_000),
        ];
        for (const identity of odd) {
          const res = await request(app).post('/v1/presence').set(BEARER).send(presenceBody({ epoch, seq: 1, identity }));
          expect(res.status, `${JSON.stringify(values)} ${JSON.stringify(identity).slice(0, 40)}`).toBe(200);
          expect(res.body).toEqual({ relayed: true });
          expect(real.text(real.sent.length - 1)).toBe(referenceText);
        }
        expect(categoryCount('r1_lexy_identity_dropped')).toBe(0);
      }
    }
  });

  it('a mode on: a valid identity is relayed with the three modes, even with the face mode off', async () => {
    setEnv({ meet: 'on', camera: 'on', idFace: 'log', idVoice: 'on', idLips: 'staff' });
    const real = realRelay();
    const app = router({ presenceRelay: real.presenceRelay });
    await bindNew(app, PLAIN.id);
    const res = await request(app).post('/v1/presence').set(BEARER).send(presenceBody({ identity: VALID_IDENTITY }));
    expect(res.status).toBe(200);
    expect(res.body).toEqual({ relayed: true });
    const packet = real.last();
    expect(packet).not.toHaveProperty('face_mode'); // the face mode is off
    expect(packet.identity).toEqual({ ...VALID_IDENTITY, modes: { face: 'log', voice: 'say', lips: 'off' } });
    expect(Object.keys(packet.identity as object)).toEqual([...IDENTITY_KEYS, 'modes']);
    expect(Object.keys((packet.identity as { modes: object }).modes)).toEqual(['face', 'voice', 'lips']);
    // today's presence fields are all there, unchanged
    expect(packet).toMatchObject({ v: 1, kind: 'presence', epoch: 1, seq: 1, face: 'absent', faces: 0, video: 'on', why: 'ok', absent_ms: 1400 });
    expect(categoryCount('r1_lexy_identity_dropped')).toBe(0);
  });

  it('a mode on and the face mode on: both the face-missing fields and the identity are relayed', async () => {
    setEnv({ meet: 'on', camera: 'on', face: 'on', idLips: 'on' });
    const real = realRelay();
    const app = router({ presenceRelay: real.presenceRelay });
    await bindNew(app, PLAIN.id);
    const res = await request(app).post('/v1/presence').set(BEARER)
      .send(presenceBody({ episode: '1-2', machine: 'local', identity: { ...VALID_IDENTITY, lips: 'still' } }));
    expect(res.status).toBe(200);
    const packet = real.last();
    expect(packet).toMatchObject({ face: 'absent', absent_ms: 1400, face_mode: 'say', episode: '1-2', machine: 'local' });
    expect(packet.identity).toEqual({ ...VALID_IDENTITY, lips: 'still', modes: { face: 'off', voice: 'off', lips: 'say' } });
  });

  const MALFORMED: Array<[string, unknown]> = [
    ['an unknown word', { ...VALID_IDENTITY, face: 'other' }],
    ['the voice word of another field', { ...VALID_IDENTITY, lips: 'enrolling' }],
    ['a word in capitals', { ...VALID_IDENTITY, face: 'OK' }],
    ['version 2', { ...VALID_IDENTITY, v: 2 }],
    ['version "1"', { ...VALID_IDENTITY, v: '1' }],
    ['a missing key', (() => { const { tmpl: _t, ...rest } = VALID_IDENTITY; return rest; })()],
    ['an unknown inner key', { ...VALID_IDENTITY, sim: 0.71 }],
    ['a time of day', { ...VALID_IDENTITY, at: '2026-12-18T10:45:00Z' }],
    ['a float counter', { ...VALID_IDENTITY, fe: 1.5 }],
    ['a negative counter', { ...VALID_IDENTITY, ve: -1 }],
    ['an episode number past 999999', { ...VALID_IDENTITY, le: 1_000_000 }],
    ['an evidence counter past 65535', { ...VALID_IDENTITY, vn: 65_536 }],
    ['a counter as text', { ...VALID_IDENTITY, ln: '3' }],
    ['null', null],
    ['an array', [VALID_IDENTITY]],
    ['a string', 'mismatch'],
    ['a number', 1],
    ['an empty object', {}],
  ];
  for (const [name, identity] of MALFORMED) {
    it(`a mode on, ${name}: 200, relayed without identity (the face fields kept), one closed warn`, async () => {
      setEnv({ meet: 'on', camera: 'on', face: 'on', idFace: 'on', idVoice: 'on', idLips: 'on' });
      const real = realRelay();
      const app = router({ presenceRelay: real.presenceRelay });
      await bindNew(app, PLAIN.id);
      const reference = await request(app).post('/v1/presence').set(BEARER).send(presenceBody({ episode: '1-1', machine: 'local' }));
      expect(reference.body).toEqual({ relayed: true });
      const referenceText = real.text(0);
      expect(JSON.parse(referenceText)).toMatchObject({ face_mode: 'say', episode: '1-1' });
      const res = await request(app).post('/v1/presence').set(BEARER).send(presenceBody({ seq: 2, episode: '1-1', machine: 'local', identity }));
      expect(res.status).toBe(200);
      expect(res.body).toEqual({ relayed: true });
      expect(real.sent).toHaveLength(2);
      expect(real.text(1)).toBe(referenceText.replace('"seq":1', '"seq":2'));
      expect(categoryCount('r1_lexy_identity_dropped')).toBe(1);
      const warns = log.warn.mock.calls.map((c) => c[0] as Record<string, unknown>).filter((e) => e.error_category === 'r1_lexy_identity_dropped');
      expect(warns).toHaveLength(1);
      expect(Object.keys(warns[0]!).sort()).toEqual(['error_category']);
      expect(JSON.stringify(allLogs())).not.toMatch(/other|0\.71|2026-12-18T10:45/);
    });
  }

  it('a mode on: an unknown other top-level key is still 400 (strict), and nothing is relayed', async () => {
    setEnv({ meet: 'on', camera: 'on', idFace: 'on', idVoice: 'on', idLips: 'on' });
    const app = router();
    await bindNew(app, PLAIN.id);
    for (const extra of [{ identities: VALID_IDENTITY }, { voice: 'ok' }, { modes: { face: 'say' } }]) {
      const res = await request(app).post('/v1/presence').set(BEARER).send(presenceBody({ identity: VALID_IDENTITY, ...extra }));
      expect(res.status, JSON.stringify(extra)).toBe(400);
      expect(res.body).toEqual({ error: 'invalid_request', field: Object.keys(extra)[0] });
    }
    expect(relay.relay).not.toHaveBeenCalled();
  });

  it('every mode off: an unknown other top-level key is still 400 too', async () => {
    const app = router();
    await bindNew(app, PLAIN.id);
    const res = await request(app).post('/v1/presence').set(BEARER).send(presenceBody({ identity: VALID_IDENTITY, identity_v2: 1 }));
    expect(res.status).toBe(400);
    expect(res.body).toEqual({ error: 'invalid_request', field: 'identity_v2' });
  });

  it('a mode on: today\'s epoch fence and no_session still answer first, valid or malformed identity', async () => {
    setEnv({ meet: 'on', camera: 'on', idFace: 'on', idVoice: 'on', idLips: 'on' });
    const app = router();
    for (const identity of [VALID_IDENTITY, { bad: 1 }]) {
      const stale = await request(app).post('/v1/presence').set(BEARER).send(presenceBody({ identity }));
      expect(stale.status).toBe(409);
      expect(stale.body).toEqual({ error: 'stale_epoch' });
    }
    const early = liveBooking({ id: '7a000000-0000-4000-8000-00000000e001', sessionId: null });
    fake.bookings.set(early.id, early);
    await bindNew(app, early.id);
    const held = await request(app).post('/v1/presence').set(BEARER).send(presenceBody({ booking_id: early.id, identity: VALID_IDENTITY }));
    expect(held.status).toBe(409);
    expect(held.body).toEqual({ error: 'no_session' });
    expect(relay.relay).not.toHaveBeenCalled();
  });

  it('the camera truth off: 404 as today, whatever the identity modes', async () => {
    setEnv({ meet: 'on', camera: 'off', idFace: 'on', idVoice: 'on', idLips: 'on' });
    const app = router();
    await bindNew(app, PLAIN.id);
    const res = await request(app).post('/v1/presence').set(BEARER).send(presenceBody({ identity: VALID_IDENTITY }));
    expect(res.status).toBe(404);
    expect(relay.relay).not.toHaveBeenCalled();
  });

  it('a staff identity setting on an ordinary booking is off for it: the identity is dropped, no warn', async () => {
    setEnv({ meet: 'on', camera: 'on', idFace: 'staff', idVoice: 'staff', idLips: 'staff' });
    const app = router();
    await bindNew(app, PLAIN.id);
    const res = await request(app).post('/v1/presence').set(BEARER).send(presenceBody({ identity: { bad: true } }));
    expect(res.status).toBe(200);
    expect(relay.relay.mock.calls[0]![2]).not.toHaveProperty('identity');
    expect(categoryCount('r1_lexy_identity_dropped')).toBe(0);
    await bindNew(app, STAFF.id);
    await request(app).post('/v1/presence').set(BEARER).send(presenceBody({ booking_id: STAFF.id, identity: VALID_IDENTITY }));
    expect((relay.relay.mock.calls[1]![2] as R1LexyPresence).identity).toEqual({ ...VALID_IDENTITY, modes: { face: 'say', voice: 'say', lips: 'say' } });
  });
});

describe('4b. the switch matrix: meet x camera x identity word x booking, on the bind and POST /presence (contract 0.6)', () => {
  const MEET = [undefined, 'staff', 'on', 'observe', 'garbage'];
  const CAMERA = [undefined, 'staff', 'on', 'garbage'];
  const WORDS = [undefined, 'off', 'log', 'staff', 'on', 'garbage'];
  /** The design's model of one booking (typed in from 0.6). */
  const model = (meet: string | undefined, camera: string | undefined, word: string | undefined, staffTrial: boolean) => {
    const integrity = meet === 'on' ? 'on' : meet === 'observe' ? 'observe' : meet === 'staff' && staffTrial ? 'on' : 'off';
    const cameraEff = camera === 'on' || (camera === 'staff' && staffTrial);
    const mode = integrity === 'off' || !cameraEff ? 'off'
      : word === 'log' ? 'log' : word === 'on' ? 'say' : word === 'staff' && staffTrial ? 'say' : 'off';
    return { integrity, cameraEff, mode };
  };

  it('every combination: the bind block and the relayed identity follow the model; alerts closed and at most one per request', async () => {
    let checked = 0;
    for (const meet of MEET) {
      for (const camera of CAMERA) {
        for (const word of WORDS) {
          for (const booking of [PLAIN, STAFF]) {
            fake = createFakeIntegrity();
            fake.bookings.set(booking.id, booking);
            log = { info: vi.fn(), warn: vi.fn(), error: vi.fn() };
            relay = { relay: vi.fn(async () => 'relayed') };
            setEnv({ meet, camera, idVoice: word });
            const m = model(meet, camera, word, booking.staffTrial);
            const name = `meet=${String(meet)} camera=${String(camera)} voice=${String(word)} ${booking.staffTrial ? 'staff' : 'ordinary'}`;
            const app = router();
            const bound = await bindNew(app, booking.id);
            expect(bound.status, name).toBe(m.integrity === 'off' ? 404 : 200);
            if (bound.status === 200) {
              if (m.mode === 'off') expect(bound.body, name).not.toHaveProperty('identity');
              else expect(bound.body.identity, name).toMatchObject({ v: 1, face: 'off', voice: m.mode, lips: 'off' });
            }
            const presence = await request(app).post('/v1/presence').set(BEARER).send(presenceBody({ booking_id: booking.id, identity: VALID_IDENTITY }));
            const presenceOk = m.integrity !== 'off' && m.cameraEff;
            expect(presence.status, name).toBe(presenceOk ? 200 : 404);
            if (presenceOk) {
              const sent = relay.relay.mock.calls[0]![2] as R1LexyPresence;
              if (m.mode === 'off') expect(sent, name).not.toHaveProperty('identity');
              else expect(sent.identity, name).toEqual({ ...VALID_IDENTITY, modes: { face: 'off', voice: m.mode, lips: 'off' } });
            } else {
              expect(relay.relay, name).not.toHaveBeenCalled();
            }
            const alerts = categoryCount('r1_lexy_identity_voice_invalid');
            if (word !== 'garbage') expect(alerts, name).toBe(0);
            else expect(alerts, name).toBeLessThanOrEqual(2); // at most one per request (bind + presence)
            if (word === 'garbage' && m.integrity !== 'off') expect(alerts, name).toBeGreaterThanOrEqual(1);
            expect(categoryCount('r1_lexy_identity_dropped'), name).toBe(0);
            expect(JSON.stringify(allLogs()), name).not.toContain('garbage');
            checked += 1;
          }
        }
      }
    }
    expect(checked).toBe(240);
  }, 30_000);
});

// ── 5. the packet's worst case ──────────────────────────────────────────────────────────────────

describe('5. the relayed packet stays within the voice\'s 512 bytes (A0 test 6; contract 0.1, 0.4)', () => {
  const machine = 'z'.repeat(32);
  const episode = '999999-999999';
  it('the fixture values are the schema maxima', () => {
    expect(R1_LEXY_PRESENCE_EPISODE.test(episode)).toBe(true);
    expect(R1_LEXY_PRESENCE_MACHINE.test(machine)).toBe(true);
    expect(R1_LEXY_PRESENCE_MACHINE.test(`${machine}z`)).toBe(false);
  });

  it('the worst case (every field at its maximum length, the face fields and the identity) is at most 512 bytes', () => {
    const worst: R1LexyPresence = {
      epoch: 1_000_000, seq: 2_000_000_000, face: 'unknown', faces: 32, video: 'stalled', why: 'speaker_view', absent_ms: 86_400_000,
      face_every_time: { face_mode: 'say', episode, machine },
      identity: { ...WORST_IDENTITY, modes: { face: 'say', voice: 'say', lips: 'say' } } as R1LexyPresence['identity'],
    };
    const bytes = r1LexyPresencePacket(worst);
    expect(bytes.byteLength).toBeLessThanOrEqual(512);
    const identity = JSON.parse(new TextDecoder().decode(bytes)).identity as Record<string, unknown>;
    expect(Buffer.byteLength(JSON.stringify(identity), 'utf8')).toBeLessThanOrEqual(220);
    const { modes: _modes, ...watcherObject } = identity;
    expect(Buffer.byteLength(JSON.stringify(watcherObject), 'utf8')).toBeLessThanOrEqual(160);
    // the voice's bound is the 512 the test pins
    const voice = readFileSync(path.join(repo, 'app/voice-livekit/r1_lexy_sight.py'), 'utf8');
    expect(voice).toMatch(/^SIGHT_MAX_PACKET_BYTES = 512$/m);
  });

  it('end to end through the route with the longest valid body: at most 512 bytes reach the agent', async () => {
    setEnv({ meet: 'on', camera: 'on', face: 'on', idFace: 'on', idVoice: 'on', idLips: 'on' });
    const real = realRelay();
    const app = router({ presenceRelay: real.presenceRelay });
    await bindNew(app, PLAIN.id);
    const res = await request(app).post('/v1/presence').set(BEARER).send(presenceBody({
      seq: 2_000_000_000, face: 'unknown', faces: 32, video: 'stalled', why: 'speaker_view', absent_ms: 86_400_000,
      episode: '1-999999', machine, identity: WORST_IDENTITY,
    }));
    expect(res.status).toBe(200);
    expect(real.sent).toHaveLength(1);
    expect(real.sent[0]!.byteLength).toBeLessThanOrEqual(512);
    expect(real.last().identity).toEqual({ ...WORST_IDENTITY, modes: { face: 'say', voice: 'say', lips: 'say' } });
  });
});

// ── 6. POST /health identity_stats ──────────────────────────────────────────────────────────────

/** Postgres prints jsonb with a space after every ':' and ','; strings here hold neither. */
const jsonbTextBytes = (value: unknown): number => Buffer.byteLength(JSON.stringify(value).replace(/([:,])/g, '$1 '), 'utf8');
const schemaAccepts = (stats: unknown): boolean =>
  r1IntegrityHealthSchema().safeParse({ booking_id: '7a000000-0000-4000-8000-00000000a001', epoch: 1, identity_stats: stats }).success;

describe('6. POST /health identity_stats (A0 rule P8, test 12)', () => {
  const STATS = {
    voice_enrol_started_at: 3.5, voice_enrol_done_at: 24.25, enrol_windows: 11, enrol_trimmed: 2, enrol_admitted_n: 9,
    enrol_rejected_echo: 1, enrol_rejected_faces: 0, enrol_rejected_lips: 1, enrol_rejected_unknown: 0,
    enrol_net_s: 14.6, enrol_mode: 'fast', voice_engine: 'ecapa', enrol_sim_med: 0.71, enrol_sim_p10: 0.52,
    voice_checks: 40, voice_checks_ok: 37, voice_check_sim_p10: 0.44, face_check_sim_p50: 0.69, voice_drift: 0, voice_adapted: 1,
  };
  const body = (extra: Record<string, unknown> = {}) => ({ booking_id: PLAIN.id, epoch: 1, connects: 1, ...extra });

  it('accepted and stored next to the counters; without it the row is as today', async () => {
    const app = router();
    await bindNew(app, PLAIN.id);
    const res = await request(app).post('/v1/health').set(BEARER).send(body({ identity_stats: STATS }));
    expect(res.status).toBe(200);
    expect(res.body).toEqual({ ok: true });
    expect(fake.health.get(`${PLAIN.id}:1`)).toMatchObject({ connects: 1, identity_stats: STATS });
    const plain = await request(app).post('/v1/health').set(BEARER).send(body({ connects: 2 }));
    expect(plain.body).toEqual({ ok: true });
    expect(fake.health.get(`${PLAIN.id}:1`)).toMatchObject({ connects: 2, identity_stats: STATS });
  });

  it('every W-N1 key of the design is accepted (the shared key list), with each enrol_mode word', () => {
    const W_N1: Record<string, unknown> = {
      voice_enrol_started_at: 2.5, voice_enrol_done_at: 31.75, enrol_windows: 12, enrol_trimmed: 1, enrol_admitted_n: 11,
      enrol_rejected_echo: 1, enrol_rejected_faces: 2, enrol_rejected_lips: 3, enrol_rejected_face_other: 0, enrol_rejected_share: 1,
      enrol_rejected_episode: 0, enrol_rejected_span: 1, enrol_rejected_unknown: 2, enrol_net_s: 18.2, voice_engine: 'ecapa',
      enrol_sim_med: 0.71, enrol_sim_p10: 0.55, enrol_purity_one_face: 0.98, enrol_purity_lips: 0.81, enrol_purity_face_ok: 1,
      enrol_split_minor_share: 0.06, enrol_split_cos: 0.42, voice_windows: 60, voice_checks: 44, voice_checks_ok: 41,
      echo_overlap_dropped: 3, echo_bank_dropped: 1, voice_span_dropped: 2, voice_check_sim_p10: 0.4, voice_check_sim_p50: 0.62,
      voice_check_sim_p90: 0.74, face_check_sim_p10: 0.5, face_check_sim_p50: 0.68, face_check_sim_p90: 0.77, voice_drift: 1,
      voice_adapted: 2, voice_low_unclear: 0,
    };
    for (const mode of ['fast', 'min', 'late', 'unguarded']) {
      expect(schemaAccepts({ ...W_N1, enrol_mode: mode }), mode).toBe(true);
    }
  });

  it('any number rounded to 0.01 within the schema\'s own bound (+-1e9) is accepted (P8: "numbers are rounded to 0.01")', () => {
    // FINDING candidate: the two-decimal check compares value * 100 with its rounding at 1e-6, which
    // floating point fails for many two-decimal values above about 1e7.
    for (const value of [0.29, 1.15, 3599.99, 9_999_999.99, 156_572_552.58, -296_992_434.15, 999_999_999.99]) {
      expect(schemaAccepts({ enrol_net_s: value }), String(value)).toBe(true);
    }
  });

  const BAD: Array<[string, unknown]> = [
    ['an unknown inner key', { ...STATS, voice_embedding: 0.1 }],
    ['a single-window similarity', { ...STATS, face_sim_last: 0.33 }],
    ['three decimals', { ...STATS, enrol_sim_med: 0.715 }],
    ['a word off its list', { ...STATS, enrol_mode: 'guarded' }],
    ['a number as text', { ...STATS, enrol_windows: '11' }],
    ['not an object', [STATS]],
    ['a string', 'stats'],
  ];
  for (const [name, stats] of BAD) {
    it(`${name}: 400 field identity_stats, nothing stored`, async () => {
      const app = router();
      await bindNew(app, PLAIN.id);
      const res = await request(app).post('/v1/health').set(BEARER).send(body({ identity_stats: stats }));
      expect(res.status).toBe(400);
      expect(res.body).toEqual({ error: 'invalid_request', field: 'identity_stats' });
      expect(fake.health.get(`${PLAIN.id}:1`)).toBeUndefined();
    });
  }

  it('over 4,096 bytes as stored: 400 identity_stats; at most 4,096 as stored: accepted (the 0224 check counts jsonb text)', async () => {
    const app = router();
    await bindNew(app, PLAIN.id);
    const bucket = [100_000, 99_999, -999_999_999.99, -999_999_999.99];
    // W-N1's number keys (typed in from the design) at their longest, then two timelines grown until
    // the stored text just passes 4,096 bytes
    const W_N1 = ['enrol_windows', 'enrol_trimmed', 'enrol_admitted_n', 'enrol_rejected_echo', 'enrol_rejected_faces',
      'enrol_rejected_lips', 'enrol_rejected_face_other', 'enrol_rejected_share', 'enrol_rejected_episode', 'enrol_rejected_span',
      'enrol_rejected_unknown', 'enrol_net_s', 'enrol_sim_med', 'enrol_sim_p10', 'enrol_purity_one_face', 'enrol_purity_lips',
      'enrol_purity_face_ok', 'enrol_split_minor_share', 'enrol_split_cos', 'voice_windows', 'voice_checks', 'voice_checks_ok',
      'echo_overlap_dropped', 'echo_bank_dropped', 'voice_span_dropped', 'voice_check_sim_p10', 'voice_check_sim_p50',
      'voice_check_sim_p90', 'face_check_sim_p10', 'face_check_sim_p50', 'face_check_sim_p90', 'voice_drift', 'voice_adapted',
      'voice_low_unclear'];
    const base: Record<string, unknown> = Object.fromEntries(W_N1.map((key) => [key, -999_999_999.99]));
    expect(schemaAccepts({ ...base })).toBe(true);
    let big: Record<string, unknown> = { ...base, timeline_voice: [] as unknown[], timeline_face: [] as unknown[] };
    for (let i = 0; jsonbTextBytes(big) <= 4096 && i < 80; i += 1) {
      const key = i % 2 === 0 ? 'timeline_voice' : 'timeline_face';
      big = { ...big, [key]: [...(big[key] as unknown[]), bucket] };
    }
    expect(jsonbTextBytes(big)).toBeGreaterThan(4096);
    expect((big.timeline_voice as unknown[]).length).toBeLessThanOrEqual(40);
    const over = await request(app).post('/v1/health').set(BEARER).send(body({ identity_stats: big }));
    expect(over.status).toBe(400);
    expect(over.body).toEqual({ error: 'invalid_request', field: 'identity_stats' });
    // one bucket fewer fits
    const voice = big.timeline_voice as unknown[];
    const face = big.timeline_face as unknown[];
    const under = face.length >= voice.length ? { ...big, timeline_face: face.slice(1) } : { ...big, timeline_voice: voice.slice(1) };
    expect(jsonbTextBytes(under)).toBeLessThanOrEqual(4096);
    const fits = await request(app).post('/v1/health').set(BEARER).send(body({ identity_stats: under }));
    expect(fits.status).toBe(200);
    // and an object whose compact JSON is within 4,096 but whose stored text is not is refused (else 0224's check fails at the database)
    const schema = r1IntegrityHealthSchema();
    const tricky = (() => {
      let candidate: Record<string, unknown> = { ...base, timeline_voice: [] as unknown[], timeline_face: [] as unknown[] };
      for (let i = 0; i < 80; i += 1) {
        const key = i % 2 === 0 ? 'timeline_voice' : 'timeline_face';
        const next = { ...candidate, [key]: [...(candidate[key] as unknown[]), bucket] };
        if (Buffer.byteLength(JSON.stringify(next)) > 4096) break;
        candidate = next;
      }
      return candidate;
    })();
    expect(Buffer.byteLength(JSON.stringify(tricky))).toBeLessThanOrEqual(4096);
    expect(jsonbTextBytes(tricky)).toBeGreaterThan(4096);
    expect(schema.safeParse(body({ identity_stats: tricky })).success).toBe(false);
  });

  it('more than 40 timeline buckets is refused; an empty bucket must have null min and med', async () => {
    const app = router();
    await bindNew(app, PLAIN.id);
    const many = await request(app).post('/v1/health').set(BEARER).send(body({ identity_stats: { timeline_voice: Array.from({ length: 41 }, () => [0, 0, null, null]) } }));
    expect(many.body).toEqual({ error: 'invalid_request', field: 'identity_stats' });
    const forty = await request(app).post('/v1/health').set(BEARER).send(body({ identity_stats: { timeline_voice: Array.from({ length: 40 }, () => [0, 0, null, null]) } }));
    expect(forty.status).toBe(200);
  });

  it('a wrong field outside identity_stats still names itself; an unknown top-level key is still 400', async () => {
    const app = router();
    await bindNew(app, PLAIN.id);
    expect((await request(app).post('/v1/health').set(BEARER).send(body({ decode_errors: -1, identity_stats: STATS }))).body)
      .toEqual({ error: 'invalid_request', field: 'decode_errors' });
    expect((await request(app).post('/v1/health').set(BEARER).send(body({ identity: STATS }))).body)
      .toEqual({ error: 'invalid_request', field: 'identity' });
  });
});

// ── 7. environment contract and OpenAPI ─────────────────────────────────────────────────────────

describe('7. the environment contract and the OpenAPI document (A0 test 13, 14)', () => {
  const NAMES = ['R1_LEXY_IDENTITY_FACE', 'R1_LEXY_IDENTITY_VOICE', 'R1_LEXY_IDENTITY_LIPS'];

  it('the three switches are documented in app/api/.env.example and never switched on there (unset = off)', () => {
    // Like the other Lexy switches they are read through the switch helper, so they are documented in
    // comments, not declared in the schema (the contract script below decides what the schema needs).
    const example = readFileSync(path.join(repo, 'app/api/.env.example'), 'utf8').replace(/\r\n/g, '\n');
    const comments = example.split('\n').filter((line) => line.startsWith('#')).join('\n');
    for (const name of NAMES) {
      expect(comments, name).toContain(name);
      const assigned = example.match(new RegExp(`^${name}=(.*)$`, 'm'));
      if (assigned) expect(assigned[1]!.trim(), name).toMatch(/^(off)?$/);
    }
  });

  it('node scripts/check-env-contract.mjs passes', () => {
    const run = spawnSync(process.execPath, ['scripts/check-env-contract.mjs'], { cwd: repo, encoding: 'utf8', timeout: 25_000 });
    expect(run.status, `${run.stdout}\n${run.stderr}`).toBe(0);
  }, 30_000);

  it('this change adds no identity route: no OpenAPI path or operation, and no router registration, names identity', () => {
    const yaml = readFileSync(path.join(repo, 'app/api/openapi/openapi.yaml'), 'utf8').replace(/\r\n/g, '\n');
    expect(yaml.match(/^ {2}\/\S*:$/gm)?.length ?? 0).toBeGreaterThan(0);
    expect(yaml).not.toMatch(/^ {2}\/\S*identity\S*:$/im);
    expect(yaml).not.toMatch(/operationId:\s*\S*identity/i);
    for (const file of ['r1-integrity.ts', 'r1-integrity-utterances.ts']) {
      const source = readFileSync(path.join(repo, 'app/api/src/routes', file), 'utf8');
      expect(source, file).not.toMatch(/\.(get|post|put|patch|delete)\(\s*['"`][^'"`]*identity/i);
    }
  });
});
