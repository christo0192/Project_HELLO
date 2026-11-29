/**
 * M037 S09: the staged role-play's start readiness on the API side.
 *
 * Owner 2026-11-28: "25 min role play or more is fine." The staged interview is about 35 minutes.
 * With R1_STAGED_ROLEPLAY_ENABLED on, the candidate page is told 35 minutes (and the 25-minute
 * role-play) only when the database is ready (hold 85 from 0147, the 35-minute notice 2026-12-02.1
 * from 0148 in force); until then the interview reads as paused and no new attempt starts. Off,
 * every answer is byte-identical to before (no read, no new key). Plus the staged orphan bound
 * and the Meet timing arithmetic the longer session must fit.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import request from 'supertest';

const mocks = vi.hoisted(() => ({
  db: { current: null as any },
  startRecording: vi.fn(),
}));

vi.mock('../lib/supabase.js', () => ({
  supabase: {
    from: (table: string) => mocks.db.current.from(table),
    rpc: (fn: string, args: unknown) => mocks.db.current.rpc(fn, args),
  },
  RESUME_BUCKET: 'resumes_v2',
}));
vi.mock('../lib/recording-egress.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../lib/recording-egress.js')>()),
  startAuthoritativeRecording: mocks.startRecording,
}));

import {
  R1_STAGED_CONSENT_RELEASE,
  R1_STAGED_HOLD_MINUTES,
  readR1StagedReadiness,
} from '../lib/r1/staged-readiness.js';
import {
  R1_LEGACY_MEET_CONSENT_RELEASE,
  R1_STAGED_CONSENT_RELEASES,
  R1_STAGED_MEET_CONSENT_RELEASE,
} from '../lib/r1/consent-releases.js';
import {
  BUSY_RETRY_AFTER_SEC,
  R1_FORMAT,
  R1_STAGED_FORMAT,
  STAGED_BUSY_RETRY_AFTER_SEC,
} from '../routes/r1-candidate.js';
import { R1_ORPHAN_LAPSE_BOUNDS, lapseOrphanedR1Sessions } from '../lib/r1/orphan-lapse.js';
import { getR1MeetProfile } from '../lib/r1/meet/profiles.js';
import { createFakeDb, baseTables, ROUND_ID, CANDIDATE_ID, type Row, type Tables } from './support/r1-fake-db.js';
import {
  LINK,
  TEMPLATE,
  WORKER_SECRET,
  buildHarness,
  grantConsent,
  seedTables,
  type Harness,
} from './support/r1-candidate-harness.js';

const FLAG = 'R1_STAGED_ROLEPLAY_ENABLED';
const ENV_KEYS = ['R1_ENABLED', 'WORKER_CONTEXT_SECRET', 'BROWSER_LIVEKIT_TARGET', FLAG];
const savedEnv: Record<string, string | undefined> = {};
let h: Harness;

beforeEach(() => {
  for (const key of ENV_KEYS) savedEnv[key] = process.env[key];
  process.env.R1_ENABLED = 'true';
  process.env.WORKER_CONTEXT_SECRET = WORKER_SECRET;
  delete process.env.BROWSER_LIVEKIT_TARGET;
  delete process.env[FLAG];
  mocks.startRecording.mockReset();
  mocks.startRecording.mockResolvedValue({ status: 'started', egressId: 'egress-must-not-happen' });
});

afterEach(() => {
  for (const key of ENV_KEYS) {
    if (savedEnv[key] === undefined) delete process.env[key];
    else process.env[key] = savedEnv[key];
  }
});

/** The harness tables with the database READY for the staged role-play (the paused activation done). */
function readyTables(): Tables {
  const tables = seedTables();
  tables.r1_settings![0]!.admission_hold_minutes = R1_STAGED_HOLD_MINUTES;
  const notice = tables.interview_round_consent_templates!.find((t) => t.id === TEMPLATE)!;
  notice.version = R1_STAGED_CONSENT_RELEASE;
  tables.interview_round_consent_templates!.push({
    ...notice, id: '40000000-0000-4000-8000-0000000000d2', locale: 'en-IN-x-staff',
  });
  return tables;
}

/** The same tables before the activation: hold 65, the notice in force is the older release. */
function darkTables(): Tables {
  const tables = seedTables();
  tables.r1_settings![0]!.admission_hold_minutes = 65;
  return tables;
}

function use(tables: Tables): Harness {
  h = buildHarness(tables);
  mocks.db.current = h.db;
  return h;
}

const post = (path: string, body: unknown) => request(h.app).post(`/api/r1${path}`).send(body as object);

function fakeDb(tables: Tables, failing: string | null = null) {
  const db = createFakeDb(tables, () => ({ data: null }));
  return {
    from: (table: string) => (table === failing
      ? { select: () => ({ eq: () => ({ maybeSingle: async () => ({ data: null, error: { message: 'boom' } }), then: (r: (v: unknown) => unknown) => Promise.resolve({ data: null, error: { message: 'boom' } }).then(r) }) }) }
      : db.client.from(table)),
    rpc: db.client.rpc,
  } as never;
}

describe('readR1StagedReadiness', () => {
  const templates = (...rows: Array<[string, string, boolean]>): Row[] =>
    rows.map(([version, locale, active], i) => ({ id: `t${i}`, version, locale, is_active: active }));

  it('is ready only at hold 85 with 2026-12-02.1 the greatest active release for both audiences', async () => {
    const tables: Tables = {
      r1_settings: [{ singleton: true, admission_hold_minutes: 85 }],
      interview_round_consent_templates: templates(
        ['2026-10-16.1', 'en-IN', true], ['2026-10-16.1', 'en-IN-x-staff', true],
        [R1_STAGED_CONSENT_RELEASE, 'en-IN', true], [R1_STAGED_CONSENT_RELEASE, 'en-IN-x-staff', true]),
    };
    expect(await readR1StagedReadiness(fakeDb(tables))).toEqual({ ready: true });
  });

  it.each([
    ['hold 65 (0147 not activated)', 65, [true, true], 'hold_not_staged'],
    ['no hold column (before 0147)', undefined, [true, true], 'hold_not_staged'],
    ['the staged release shipped inactive (0148, dark)', 85, [false, false], 'notice_not_staged'],
    ['only one audience active', 85, [true, false], 'notice_not_staged'],
  ] as const)('is not ready with %s', async (_label, hold, [candidate, staff], reason) => {
    const tables: Tables = {
      r1_settings: [{ singleton: true, ...(hold === undefined ? {} : { admission_hold_minutes: hold }) }],
      interview_round_consent_templates: templates(
        ['2026-10-16.1', 'en-IN', true], ['2026-10-16.1', 'en-IN-x-staff', true],
        [R1_STAGED_CONSENT_RELEASE, 'en-IN', candidate], [R1_STAGED_CONSENT_RELEASE, 'en-IN-x-staff', staff]),
    };
    expect(await readR1StagedReadiness(fakeDb(tables))).toEqual({ ready: false, reason });
  });

  it('is not ready when a later release is in force (it is not the staged notice)', async () => {
    const tables: Tables = {
      r1_settings: [{ singleton: true, admission_hold_minutes: 85 }],
      interview_round_consent_templates: templates(
        [R1_STAGED_CONSENT_RELEASE, 'en-IN', true], [R1_STAGED_CONSENT_RELEASE, 'en-IN-x-staff', true],
        ['2026-12-09.1', 'en-IN', true], ['2026-12-09.1', 'en-IN-x-staff', true]),
    };
    expect(await readR1StagedReadiness(fakeDb(tables))).toEqual({ ready: false, reason: 'notice_not_staged' });
  });

  // M035 S10 (0149): the Meet wording is a second axis. The staged role-play may run under the
  // staged Meet notice too (it says 35 minutes), never under the legacy Meet notice (30 minutes).
  it('is ready at hold 85 with the staged Meet notice (2026-12-03.2) the greatest active release', async () => {
    const tables: Tables = {
      r1_settings: [{ singleton: true, admission_hold_minutes: 85 }],
      interview_round_consent_templates: templates(
        ['2026-10-16.1', 'en-IN', true], ['2026-10-16.1', 'en-IN-x-staff', true],
        [R1_STAGED_CONSENT_RELEASE, 'en-IN', false], [R1_STAGED_CONSENT_RELEASE, 'en-IN-x-staff', false],
        [R1_LEGACY_MEET_CONSENT_RELEASE, 'en-IN', false], [R1_LEGACY_MEET_CONSENT_RELEASE, 'en-IN-x-staff', false],
        [R1_STAGED_MEET_CONSENT_RELEASE, 'en-IN', true], [R1_STAGED_MEET_CONSENT_RELEASE, 'en-IN-x-staff', true]),
    };
    expect(await readR1StagedReadiness(fakeDb(tables))).toEqual({ ready: true });
  });

  it.each([
    ['the legacy Meet notice in force (it says 30 minutes)', [R1_LEGACY_MEET_CONSENT_RELEASE, true, true], 'notice_not_staged'],
    ['the staged Meet notice for one audience only', [R1_STAGED_MEET_CONSENT_RELEASE, true, false], 'notice_not_staged'],
    ['the staged Meet notice shipped inactive (0149, dark)', [R1_STAGED_MEET_CONSENT_RELEASE, false, false], 'notice_not_staged'],
  ] as const)('is not ready at hold 85 with %s', async (_label, [version, candidate, staff], reason) => {
    const tables: Tables = {
      r1_settings: [{ singleton: true, admission_hold_minutes: 85 }],
      interview_round_consent_templates: templates(
        ['2026-10-16.1', 'en-IN', true], ['2026-10-16.1', 'en-IN-x-staff', true],
        [version, 'en-IN', candidate], [version, 'en-IN-x-staff', staff]),
    };
    expect(await readR1StagedReadiness(fakeDb(tables))).toEqual({ ready: false, reason });
  });

  it('is not ready at hold 65 even with the staged Meet notice in force', async () => {
    const tables: Tables = {
      r1_settings: [{ singleton: true, admission_hold_minutes: 65 }],
      interview_round_consent_templates: templates(
        [R1_STAGED_MEET_CONSENT_RELEASE, 'en-IN', true], [R1_STAGED_MEET_CONSENT_RELEASE, 'en-IN-x-staff', true]),
    };
    expect(await readR1StagedReadiness(fakeDb(tables))).toEqual({ ready: false, reason: 'hold_not_staged' });
  });

  it('accepts exactly the two 35-minute releases, both sorting after 2026-12-02.1 for the Meet one', () => {
    expect(R1_STAGED_CONSENT_RELEASES).toEqual([R1_STAGED_CONSENT_RELEASE, R1_STAGED_MEET_CONSENT_RELEASE]);
    expect(R1_STAGED_MEET_CONSENT_RELEASE > R1_STAGED_CONSENT_RELEASE).toBe(true);
    expect(R1_LEGACY_MEET_CONSENT_RELEASE > R1_STAGED_CONSENT_RELEASE).toBe(true);
  });

  it('fails closed on any failed read', async () => {
    const tables: Tables = { r1_settings: [{ singleton: true, admission_hold_minutes: 85 }], interview_round_consent_templates: [] };
    for (const failing of ['r1_settings', 'interview_round_consent_templates']) {
      expect(await readR1StagedReadiness(fakeDb(tables, failing)), failing).toEqual({ ready: false, reason: 'unreadable' });
    }
    const throwing = { from: () => { throw new Error('offline'); } } as never;
    expect(await readR1StagedReadiness(throwing)).toEqual({ ready: false, reason: 'unreadable' });
  });

  it('sorts after every release before it, including the one M035 reserved (2026-12-01.1)', () => {
    for (const earlier of ['2026-10-06.1', '2026-10-16.1', '2026-12-01.1']) {
      expect(R1_STAGED_CONSENT_RELEASE > earlier, earlier).toBe(true);
    }
  });
});

describe('the staged format and busy answer', () => {
  it('adds only the optional role-play fields to the legacy format', () => {
    expect(R1_STAGED_FORMAT).toEqual({ ...R1_FORMAT, duration_minutes: 35, roleplay_minutes: 25, roleplay_mode: 'staged_v1' });
    expect(Object.keys(R1_FORMAT)).toEqual(['duration_minutes', 'camera_required', 'microphone_required', 'interviewer', 'includes_role_play']);
    expect(R1_FORMAT.duration_minutes).toBe(30);
    expect([BUSY_RETRY_AFTER_SEC, STAGED_BUSY_RETRY_AFTER_SEC]).toEqual([1800, 2100]);
  });
});

describe('POST /api/r1/status with the staged flag', () => {
  it('off: the answer is today\'s exactly, even on a ready database, and nothing new is read', async () => {
    use(readyTables());
    const response = await post('/status', { token: LINK });
    expect(response.status).toBe(200);
    expect(response.body.format).toEqual(R1_FORMAT);
    expect(Object.keys(response.body.format)).not.toContain('roleplay_minutes');
    expect(response.body.availability).toBe('open');
  });

  it('on and ready: 35 minutes, the 25-minute role-play and the mode, and the interview is open', async () => {
    process.env[FLAG] = 'true';
    use(readyTables());
    grantConsent(h.tables);
    const response = await post('/status', { token: LINK });
    expect(response.status).toBe(200);
    expect(response.body.format).toEqual({
      duration_minutes: 35, camera_required: true, microphone_required: true, interviewer: 'ai',
      includes_role_play: true, roleplay_minutes: 25, roleplay_mode: 'staged_v1',
    });
    expect(response.body.availability).toBe('open');
    expect(response.body.can_start).toBe(true);
  });

  it('on but not ready: paused, never startable, and the format of the notice in force', async () => {
    process.env[FLAG] = 'true';
    use(darkTables());
    grantConsent(h.tables);
    const response = await post('/status', { token: LINK });
    expect(response.status).toBe(200);
    expect(response.body.availability).toBe('paused');
    expect(response.body.can_start).toBe(false);
    expect(response.body.format).toEqual(R1_FORMAT);
  });
});

describe('POST /api/r1/attempts with the staged flag', () => {
  it('on but not ready: refused as paused before any admission, no start spent', async () => {
    process.env[FLAG] = 'true';
    use(darkTables());
    grantConsent(h.tables);
    const response = await post('/attempts', { token: LINK });
    expect(response.status).toBe(409);
    expect(response.body).toEqual({ error: 'r1_paused' });
    expect(h.db.rpcCalls.filter((call) => call.fn === 'r1_admit_attempt')).toEqual([]);
    expect(h.tables.call_sessions).toEqual([]);
  });

  it('on and ready: admitted; a second simultaneous start is told about 35 minutes', async () => {
    process.env[FLAG] = 'true';
    use(readyTables());
    grantConsent(h.tables);
    const [a, b] = await Promise.all([post('/attempts', { token: LINK }), post('/attempts', { token: LINK })]);
    expect([a.status, b.status].sort()).toEqual([201, 409]);
    const busy = a.status === 409 ? a : b;
    expect(busy.body).toEqual({ error: 'r1_busy', retry_after_sec: 2100 });
    expect(busy.headers['retry-after']).toBe('2100');
  });

  it('off: the busy answer is still 30 minutes and readiness is never consulted', async () => {
    use(darkTables());
    grantConsent(h.tables);
    const [a, b] = await Promise.all([post('/attempts', { token: LINK }), post('/attempts', { token: LINK })]);
    expect([a.status, b.status].sort()).toEqual([201, 409]);
    const busy = a.status === 409 ? a : b;
    expect(busy.body).toEqual({ error: 'r1_busy', retry_after_sec: 1800 });
  });
});

describe('the staged orphan bound (55 minutes, chosen by the session\'s own marker)', () => {
  const NOW = new Date('2026-10-08T06:00:00.000Z');
  const minutesAgo = (minutes: number): string => new Date(NOW.getTime() - minutes * 60_000).toISOString();
  const SID = '70000000-0000-4000-8000-000000000091';

  function tablesAt(idleMinutes: number, marker: 'staged' | 'legacy' | 'none'): Tables {
    const tables = baseTables();
    tables.call_sessions = [{
      id: SID, candidate_id: CANDIDATE_ID, role_id: null, interview_round_id: ROUND_ID, mode: 'browser',
      status: 'in_progress', terminal_reason: null, started_at: minutesAgo(120), waiting_at: null,
      updated_at: minutesAgo(idleMinutes), ended_at: null,
    }];
    tables.transcript_turns = [];
    tables.r1_usage_ledger = [];
    tables.interview_round_attempts = [{ session_id: SID, round_id: ROUND_ID, attempt_number: 1, outcome: null, counted: false }];
    tables.r1_admin_log = marker === 'none' ? [] : [{
      session_id: SID, event_type: 'session_facts',
      payload: marker === 'staged' ? { roleplay_mode: 'staged_v1', pins: {} } : { pins: {} },
    }];
    return tables;
  }
  const settle = vi.fn((fn: string) => (fn === 'r1_settle_attempt' ? { data: { status: 'ok', counted: false } } : { data: { status: 'ok' } }));
  async function lapse(tables: Tables, failAdminLog = false) {
    const db = createFakeDb(tables, settle);
    const client = failAdminLog
      ? { ...db.client, from: (table: string) => (table === 'r1_admin_log'
        ? { select: () => ({ eq: () => ({ eq: () => ({ limit: async () => ({ data: null, error: { message: 'boom' } }) }) }) }) }
        : db.client.from(table)) }
      : db.client;
    return lapseOrphanedR1Sessions(client as never, NOW);
  }

  it('is 55 minutes: past the staged 2460 s residency, the 90 s rejoin grace and 10 minutes', () => {
    expect(R1_ORPHAN_LAPSE_BOUNDS.stagedInProgressIdleSec).toBe(3300);
    expect(R1_ORPHAN_LAPSE_BOUNDS.stagedInProgressIdleSec).toBeGreaterThan(2460 + 90 + 10 * 60);
    expect(R1_ORPHAN_LAPSE_BOUNDS.inProgressIdleSec).toBe(3000);
  });

  it('a staged session idle 52 minutes is kept; a legacy or unmarked one lapses as before', async () => {
    const staged = tablesAt(52, 'staged');
    expect((await lapse(staged)).lapsed).toBe(0);
    expect(staged.call_sessions![0]!.status).toBe('in_progress');
    for (const marker of ['legacy', 'none'] as const) {
      const tables = tablesAt(52, marker);
      expect((await lapse(tables)).lapsed, marker).toBe(1);
      expect(tables.call_sessions![0]!.status, marker).toBe('failed');
    }
  });

  it('a staged session idle past 55 minutes lapses; one idle under 50 is never asked about', async () => {
    const late = tablesAt(56, 'staged');
    expect((await lapse(late)).lapsed).toBe(1);
    // Under the legacy 50 minutes the marker is never read: a failing read would count an error.
    const fresh = tablesAt(40, 'staged');
    expect(await lapse(fresh, true)).toMatchObject({ lapsed: 0, errors: 0 });
    const legacyLate = tablesAt(60, 'none');
    expect(await lapse(legacyLate, true)).toMatchObject({ lapsed: 1, errors: 0 });
  });

  it('cannot tell the bound when the marker read fails: not lapsed, counted as an error', async () => {
    const tables = tablesAt(52, 'none');
    const result = await lapse(tables, true);
    expect(result).toMatchObject({ lapsed: 0, errors: 1 });
    expect(tables.call_sessions![0]!.status).toBe('in_progress');
  });
});

describe('Meet timing still fits the staged session (M034 profile, unchanged)', () => {
  it('the bot lead plus the staged residency stays inside the recording timeout and the call cap', () => {
    const profile = getR1MeetProfile('r1_dex_sales')!;
    expect(profile.maxCallMinutes).toBe(45);
    expect(profile.automaticLeave.inCallRecordingTimeoutSec).toBe(2700);
    expect(2460 + profile.botJoinLeadSec).toBeLessThan(profile.automaticLeave.inCallRecordingTimeoutSec);
    expect(2460 + profile.botJoinLeadSec).toBeLessThanOrEqual(profile.maxCallMinutes * 60);
  });
});
