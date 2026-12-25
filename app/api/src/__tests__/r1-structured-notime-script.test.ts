/**
 * No time pressure (orchestrator rulings 2026-12-25, R2.1 and R2.3; design notime v1 sections 3 and 5,
 * A3 to A5, A10, A13, A17; attack M2): saving and publishing a structured bot when there is no maximum
 * per bot.
 *
 *   - `max_minutes` is retired in place at 30: a save sent with 12, 30, 45 or without the key is
 *     accepted and stores 30; publish, duplicate and discard store 30 too; the code
 *     `max_minutes_over_limit` never appears;
 *   - the estimate is never refused for length: `estimate_over_limit` is gone; an estimate over 60
 *     minutes (3600 s, the voice safety stop) gives the warning `estimate_over_safety_stop` only, and
 *     the bot still publishes; exactly 3600 s gives no warning;
 *   - the public-slot rule is a WARNING (M2): an attached bot whose estimate is longer than the public
 *     booking slot saves valid and publishes, with the warning `public_slot_too_short`; the stored
 *     `max_minutes` plays no part; with public booking off there is no such warning;
 *   - role checks unchanged: a viewer cannot save or publish.
 *
 * Which tests wait for the new API (fail on main 8b6f4fee8, by design): every test whose name starts
 * with "NEW:". Every other test states a rule that holds today and must keep holding.
 *
 * ═════════════════════════════════════════════════════════════════════════════════════════════
 *  ASSUMED NAMES AND SHAPES (the rulings fix the codes; the rest is today's shape, kept)
 *
 *  S1. The save answer stays 200 {revision, valid, errors, warnings, estimate_seconds}; the publish
 *      answer stays 200 {version, status, warnings}; issues are {path, code}. Only the CODES are
 *      asserted (`estimate_over_safety_stop`, `public_slot_too_short`), never their paths (the design
 *      suggests `script`; the rulings do not fix it).
 *  S2. The settings body may omit `max_minutes` (R2.1 "without the key is accepted").
 *  S3. "Writes 30 on every save and publish" (R2.1) is read literally: after a publish the bot's column
 *      is 30 and the new version's `spoken.max_minutes` is 30, even when the column held 25 or 45
 *      before (written by an older API). A duplicate and a discard are saves too and store 30.
 *  S4. The public slot is read through getR1MeetPublicConfig() (mocked here as in r1-bots-jobs.test.ts).
 *  S5. The voice safety stop is the literal line `SAFETY_STOP_SECONDS = 3600.0` in
 *      app/voice-livekit/r1_structured_conductor.py (R1.1); the API's 60-minute threshold must equal it.
 * ═════════════════════════════════════════════════════════════════════════════════════════════
 */
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import request from 'supertest';

vi.mock('../lib/supabase.js', async () => {
  const { botsDb } = await import('./support/r1-bots-fake-db.js');
  return { supabase: botsDb.client, RESUME_BUCKET: 'resumes_v2' };
});

// The public booking slot, driven per test (null = the real config: public booking off in tests).
const publicSlot = vi.hoisted(() => ({ minutes: null as number | null }));
vi.mock('../lib/r1/meet/config.js', async (importOriginal) => {
  const real = await importOriginal<typeof import('../lib/r1/meet/config.js')>();
  const on = (minutes: number) => ({
    status: 'on', meetMode: 'calendar', botMode: 'guest', google: { authMode: 'oauth_refresh', dexEmail: 'dex@example.com', clientId: 'x' },
    slot: {
      slotMinutes: minutes, stepMinutes: 30, firstStartMinuteIst: 540, lastStartMinuteIst: 1230, isoWeekdays: [1, 2, 3, 4, 5, 6, 7],
      closedDates: [], minNoticeMinutes: 60, horizonDays: 7, slotCapacity: 15, browserHeadroom: 0, publicDailyCap: 20,
    },
  });
  return {
    ...real,
    getR1MeetPublicConfig: ((...args: Parameters<typeof real.getR1MeetPublicConfig>) =>
      (publicSlot.minutes === null ? real.getR1MeetPublicConfig(...args) : on(publicSlot.minutes))) as unknown as typeof real.getR1MeetPublicConfig,
    r1MeetPublicActive: ((...args: Parameters<typeof real.r1MeetPublicActive>) =>
      (publicSlot.minutes === null ? real.r1MeetPublicActive(...args) : true)) as unknown as typeof real.r1MeetPublicActive,
  };
});

import { createApp } from '../app.js';
import { mockAuthGetUser, type AuthUser } from '../lib/auth.js';
import { MemoryRateLimitStore, setRateLimitStore } from '../lib/rate-limit.js';
import { ScriptV1, validateForPublish, type ScriptV1Value } from '../lib/r1/structured/script.js';
import { syncScorecard, type ScorecardV1Value } from '../lib/r1/structured/scorecard.js';
import { estimateMinutes, estimateScript } from '../lib/r1/structured/estimate.js';
import { botsDb, type Row } from './support/r1-bots-fake-db.js';
import {
  AUTH, BOT_A, BOT_B, BOT_C, INT1, INT2, JOB_1, JWT, VIEWER, seedAttachment, seedBot, seedMapping, topic, validScorecard, validScript,
} from './support/r1-bots-fixtures.js';

// ─────────────────────────────────────────────────────────────────────────────────────────────
// Scripts with known estimates (the estimate table is unchanged by this release, design 1.5)
// ─────────────────────────────────────────────────────────────────────────────────────────────

type Kind = 'competency' | 'criteria' | 'open_ended';
type Depth = 'minimal' | 'probing' | 'deep_dive';
const WORDS = ['search', 'billing', 'payments', 'alerts', 'storage', 'routing', 'pricing', 'ranking', 'reports', 'support', 'logging', 'signup'];
const D: [Kind, Depth] = ['competency', 'deep_dive'];
const CP: [Kind, Depth] = ['competency', 'probing'];
const OD: [Kind, Depth] = ['open_ended', 'deep_dive'];

/** A publishable script: no warm-up, no check, no closing topic; `sections` of [kind, depth] topics. */
function scriptOf(smallTalk: boolean, sections: Array<Array<[Kind, Depth]>>): ScriptV1Value {
  const base = validScript();
  let n = 0;
  return ScriptV1.parse({
    ...base,
    intro: { ...base.intro, small_talk: smallTalk },
    core: {
      sections: sections.map((list, s) => ({
        id: `s_ntsect${String(s + 1).padStart(4, '0')}`,
        title: `Experience with ${WORDS[s]}`,
        goal: 'Learn how the candidate builds production systems.',
        topics: list.map(([kind, depth]) => {
          n += 1;
          const word = WORDS[n - 1]!;
          return topic({
            id: `t_nttopic${String(n).padStart(3, '0')}`, kind, depth, title: `System design for ${word}`,
            question: { mode: 'typed', text: `Tell me about the ${word} system you designed and how you kept it reliable?`, from_sha: null },
          });
        }),
      })),
    },
    wrapup: { topics: [], answer_candidate_questions: true, closing_note: '' },
  });
}

/** 180 fixed + 6 Deep competency = 2700 s: 45 minutes. */
const S_2700 = () => scriptOf(true, [[D, D], [D, D], [D, D]]);
/** 190 fixed + 6 Deep competency = 2710 s: 46 minutes. */
const S_2710 = () => scriptOf(true, [[D, D], [D, D], [D], [D]]);
/** 120 fixed + 7 Deep competency + Deep open + Probing competency = 3600 s: exactly the safety stop. */
const S_3600 = () => scriptOf(false, [[D, D, D], [D, D, D], [D, OD, CP]]);
/** 130 fixed + the same topics = 3610 s: just over the safety stop. */
const S_3610 = () => scriptOf(false, [[D, D, D], [D, D], [D, D], [OD, CP]]);
/** 120 fixed + 10 Deep competency + Probing open = 4500 s: 75 minutes. */
const S_4500 = () => scriptOf(false, [[D, D, D, D], [D, D, D], [D, D, D, ['open_ended', 'probing']]]);

// ─────────────────────────────────────────────────────────────────────────────────────────────
// Helpers
// ─────────────────────────────────────────────────────────────────────────────────────────────

const BOT_D = 'b0000000-0000-4000-8000-0000000000dd';
const here = path.dirname(fileURLToPath(import.meta.url));
const CONDUCTOR_PY = path.resolve(here, '../../../voice-livekit/r1_structured_conductor.py');

function errorCode(body: any): string | undefined {
  if (typeof body?.error === 'string') return body.error;
  if (typeof body?.error?.code === 'string') return body.error.code;
  if (typeof body?.code === 'string') return body.code;
  return undefined;
}
const codes = (list: unknown): string[] => (Array.isArray(list) ? list : []).map((issue: Row) => String(issue?.code));

function appFor(user: AuthUser) {
  return createApp({
    nodeEnv: 'test', webOrigin: 'http://localhost:5173',
    authDeps: { getUser: mockAuthGetUser(user, JWT) }, auditSinkOverride: async () => {},
  });
}
function bot(id: string): Row { return botsDb.rows('r1_bots').find((b) => b.id === id) as Row; }
function versions(id: string): Row[] { return botsDb.rows('r1_bot_versions').filter((v) => v.bot_id === id).sort((a, b) => a.version - b.version); }

/**
 * Autosave. `minutes`: a number is sent as `settings.max_minutes`; `'absent'` sends no such key;
 * undefined sends the stored column (today's web behaviour).
 */
async function save(user: AuthUser, id: string, opts: { script?: ScriptV1Value; minutes?: number | 'absent' } = {}) {
  const current = bot(id);
  const script = opts.script ?? (current.draft_script as ScriptV1Value);
  const settings: Row = {
    name: current.name, role_name: current.role_name, job_description: current.job_description, candidate_facts: current.candidate_facts,
    max_minutes: opts.minutes === undefined ? current.max_minutes : opts.minutes,
  };
  if (opts.minutes === 'absent') delete settings.max_minutes;
  return request(appFor(user)).put(`/api/r1-bots/${id}/draft`).set(AUTH).send({
    revision: current.draft_revision, script, scorecard: syncScorecard(script, current.draft_scorecard as ScorecardV1Value), settings,
  });
}
async function publish(user: AuthUser, id: string, goLive = true) {
  return request(appFor(user)).post(`/api/r1-bots/${id}/publish`).set(AUTH).send({ revision: bot(id).draft_revision, go_live: goLive });
}

beforeEach(() => {
  publicSlot.minutes = null;
  const tables: Record<string, Row[]> = { audit_events: [] };
  seedBot(tables, { id: BOT_A, owner: INT1.id, name: 'Applied AI screen', status: 'draft', revision: 2 });
  seedBot(tables, { id: BOT_B, owner: INT2.id, name: 'Data screen', status: 'live' });
  seedBot(tables, { id: BOT_C, owner: INT1.id, name: 'Attached screen', status: 'live' });
  seedBot(tables, { id: BOT_D, owner: INT1.id, name: 'Older screen', status: 'draft', settings: { max_minutes: 25 } });
  seedMapping(tables, JOB_1);
  seedAttachment(tables, BOT_C, JOB_1);
  botsDb.reset(tables);
  setRateLimitStore(new MemoryRateLimitStore());
  vi.stubEnv('R1_ENABLED', 'true');
  vi.stubEnv('R1_STRUCTURED_BUILDER', 'on');
  vi.stubEnv('R1_STRUCTURED_INTERVIEWS', 'on');
  vi.stubEnv('RATE_LIMIT_IP', '100000');
  vi.stubEnv('RATE_LIMIT_DEFAULT', '100000');
});

afterEach(() => {
  publicSlot.minutes = null;
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
});

describe('the fixture scripts (sanity: known estimates, no publish error)', () => {
  it.each([
    ['S_2700', S_2700, 2700, 45],
    ['S_2710', S_2710, 2710, 46],
    ['S_3600', S_3600, 3600, 60],
    ['S_3610', S_3610, 3610, 61],
    ['S_4500', S_4500, 4500, 75],
  ] as const)('%s estimates %i s (%i minutes) and has no publish error', (_name, make, seconds, minutes) => {
    const script = make();
    expect(estimateScript(script).total_seconds).toBe(seconds);
    expect(estimateMinutes(seconds)).toBe(minutes);
    const report = validateForPublish({
      script, scorecard: validScorecard(script),
      spoken: { max_minutes: 30, role_name: 'Applied AI Engineer', job_description: '', candidate_facts: '' },
    });
    expect(report.errors).toEqual([]);
  });
});

describe('max_minutes is retired in place at 30 (R2.1)', () => {
  it('a save sent with 30 is accepted and stores 30', async () => {
    const res = await save(INT1, BOT_A, { minutes: 30 });
    expect(res.status, JSON.stringify(res.body)).toBe(200);
    expect(bot(BOT_A).max_minutes).toBe(30);
  });

  it.each([12, 45, 'absent'] as const)('NEW: a save sent with max_minutes %s is accepted and stores 30', async (minutes) => {
    const res = await save(INT1, BOT_A, { minutes });
    expect(res.status, JSON.stringify(res.body)).toBe(200);
    expect(bot(BOT_A).max_minutes).toBe(30);
    expect(JSON.stringify(res.body)).not.toContain('max_minutes_over_limit');
  });

  it('NEW: after a save sent with 45, the published version says 30 and no max_minutes_over_limit appears', async () => {
    expect((await save(INT1, BOT_A, { minutes: 45 })).status).toBe(200);
    const res = await publish(INT1, BOT_A);
    expect(res.status, JSON.stringify(res.body)).toBe(200);
    expect(JSON.stringify(res.body)).not.toContain('max_minutes_over_limit');
    expect(versions(BOT_A).at(-1)!.spoken.max_minutes).toBe(30);
  });

  it('NEW: a bot whose column holds 25 (an older API wrote it) publishes with spoken.max_minutes 30', async () => {
    expect(bot(BOT_D).max_minutes).toBe(25);
    const res = await publish(INT1, BOT_D);
    expect(res.status, JSON.stringify(res.body)).toBe(200);
    expect(versions(BOT_D).at(-1)!.spoken.max_minutes).toBe(30);
    expect(bot(BOT_D).max_minutes).toBe(30);
  });

  it('NEW: a bot whose column holds 45 publishes (never 409 max_minutes_over_limit) with spoken.max_minutes 30', async () => {
    bot(BOT_D).max_minutes = 45;
    const res = await publish(INT1, BOT_D);
    expect(res.status, JSON.stringify(res.body)).toBe(200);
    expect(errorCode(res.body)).not.toBe('max_minutes_over_limit');
    expect(versions(BOT_D).at(-1)!.spoken.max_minutes).toBe(30);
  });

  it('a new bot stores 30', async () => {
    const res = await request(appFor(INT1)).post('/api/r1-bots').set(AUTH).send({ name: 'Fresh screen', bot_type: 'structured' });
    expect(res.status, JSON.stringify(res.body)).toBe(201);
    expect(botsDb.rows('r1_bots').find((b) => b.name === 'Fresh screen')!.max_minutes).toBe(30);
  });

  it('NEW: a duplicate of a bot whose column holds 25 stores 30', async () => {
    const res = await request(appFor(INT1)).post(`/api/r1-bots/${BOT_D}/duplicate`).set(AUTH).send({});
    expect(res.status, JSON.stringify(res.body)).toBe(201);
    expect(botsDb.rows('r1_bots').find((b) => b.name === 'Copy of Older screen')!.max_minutes).toBe(30);
  });

  it('NEW: discard back to a version whose spoken.max_minutes is 20 stores 30', async () => {
    const version = versions(BOT_B)[0]!;
    version.spoken = { ...version.spoken, max_minutes: 20 };
    const changed = validScript();
    changed.core.sections[0]!.title = 'Not yet published';
    expect((await save(INT2, BOT_B, { script: changed })).status).toBe(200);
    const res = await request(appFor(INT2)).post(`/api/r1-bots/${BOT_B}/discard`).set(AUTH).send({ revision: bot(BOT_B).draft_revision });
    expect(res.status, JSON.stringify(res.body)).toBe(200);
    expect(bot(BOT_B).max_minutes).toBe(30);
  });
});

describe('the estimate is never a limit (R2.3)', () => {
  it('NEW: a 45-minute bot saves and publishes with neither estimate_over_limit nor estimate_over_safety_stop', async () => {
    const saved = await save(INT1, BOT_A, { script: S_2700() });
    expect(saved.status, JSON.stringify(saved.body)).toBe(200);
    expect(saved.body.valid).toBe(true);
    expect(codes(saved.body.warnings)).not.toContain('estimate_over_limit');
    expect(codes(saved.body.warnings)).not.toContain('estimate_over_safety_stop');
    const res = await publish(INT1, BOT_A);
    expect(res.status, JSON.stringify(res.body)).toBe(200);
    expect(codes(res.body.warnings)).not.toContain('estimate_over_limit');
  });

  it('NEW: exactly 3600 s (60 minutes) gives no length warning at all', async () => {
    const saved = await save(INT1, BOT_A, { script: S_3600() });
    expect(saved.status, JSON.stringify(saved.body)).toBe(200);
    expect(saved.body.estimate_seconds).toBe(3600);
    expect(codes(saved.body.warnings)).not.toContain('estimate_over_safety_stop');
    expect(codes(saved.body.warnings)).not.toContain('estimate_over_limit');
  });

  it('NEW: 3610 s gives the warning estimate_over_safety_stop only, and the bot still publishes', async () => {
    const saved = await save(INT1, BOT_A, { script: S_3610() });
    expect(saved.status, JSON.stringify(saved.body)).toBe(200);
    expect(saved.body.valid).toBe(true);
    expect(codes(saved.body.errors)).toEqual([]);
    expect(codes(saved.body.warnings)).toContain('estimate_over_safety_stop');
    expect(codes(saved.body.warnings)).not.toContain('estimate_over_limit');
    const res = await publish(INT1, BOT_A);
    expect(res.status, JSON.stringify(res.body)).toBe(200);
    expect(res.body.status).toBe('live');
    expect(codes(res.body.warnings)).toContain('estimate_over_safety_stop');
    expect(versions(BOT_A)).toHaveLength(1);
  });

  it('NEW: a 75-minute bot goes live (warning only)', async () => {
    expect((await save(INT1, BOT_A, { script: S_4500() })).status).toBe(200);
    const res = await publish(INT1, BOT_A);
    expect(res.status, JSON.stringify(res.body)).toBe(200);
    expect(codes(res.body.warnings)).toContain('estimate_over_safety_stop');
  });

  it('NEW: the API\'s 60-minute threshold is the voice safety stop (SAFETY_STOP_SECONDS in r1_structured_conductor.py)', () => {
    const source = readFileSync(CONDUCTOR_PY, 'utf8');
    const match = /^SAFETY_STOP_SECONDS\s*(?::\s*float\s*)?=\s*([0-9]+(?:\.[0-9]+)?)\s*$/m.exec(source);
    expect(match, 'SAFETY_STOP_SECONDS = 3600.0 not found in r1_structured_conductor.py').not.toBeNull();
    // The warning boundary asserted above (3600 none, 3610 warned) is the same number.
    expect(Number(match![1])).toBe(3600);
  });
});

describe('the public booking slot is a warning, never a refusal (R2.3, attack M2)', () => {
  it('NEW: an attached bot estimated at 46 minutes with a 45-minute slot saves valid and publishes, with public_slot_too_short as a warning', async () => {
    publicSlot.minutes = 45;
    const saved = await save(INT1, BOT_C, { script: S_2710() });
    expect(saved.status, JSON.stringify(saved.body)).toBe(200);
    expect(saved.body.valid).toBe(true);
    expect(codes(saved.body.errors)).not.toContain('public_slot_too_short');
    expect(codes(saved.body.warnings)).toContain('public_slot_too_short');
    const before = versions(BOT_C).length;
    const res = await publish(INT1, BOT_C, false);
    expect(res.status, JSON.stringify(res.body)).toBe(200);
    expect(codes(res.body.warnings)).toContain('public_slot_too_short');
    expect(versions(BOT_C)).toHaveLength(before + 1);
  });

  it('an attached bot estimated at exactly the slot (45 minutes) gets no public_slot_too_short', async () => {
    publicSlot.minutes = 45;
    const saved = await save(INT1, BOT_C, { script: S_2700() });
    expect(saved.status, JSON.stringify(saved.body)).toBe(200);
    expect(JSON.stringify(saved.body)).not.toContain('public_slot_too_short');
    const res = await publish(INT1, BOT_C, false);
    expect(res.status, JSON.stringify(res.body)).toBe(200);
    expect(JSON.stringify(res.body)).not.toContain('public_slot_too_short');
  });

  it('NEW: the stored max_minutes plays no part: a 9-minute bot (column 30) attached under a 25-minute slot publishes with no slot issue', async () => {
    publicSlot.minutes = 25;
    expect(estimateMinutes(estimateScript(validScript()).total_seconds)).toBe(9);
    const saved = await save(INT1, BOT_C, { script: validScript(), minutes: 30 });
    expect(saved.status, JSON.stringify(saved.body)).toBe(200);
    expect(saved.body.valid).toBe(true);
    expect(JSON.stringify(saved.body)).not.toContain('public_slot_too_short');
    const res = await publish(INT1, BOT_C, false);
    expect(res.status, JSON.stringify(res.body)).toBe(200);
    expect(JSON.stringify(res.body)).not.toContain('public_slot_too_short');
  });

  it('with public booking off a 75-minute attached bot has no slot issue and publishes', async () => {
    const saved = await save(INT1, BOT_C, { script: S_4500() });
    expect(saved.status, JSON.stringify(saved.body)).toBe(200);
    expect(JSON.stringify(saved.body)).not.toContain('public_slot_too_short');
    const res = await publish(INT1, BOT_C, false);
    expect(res.status, JSON.stringify(res.body)).toBe(200);
    expect(JSON.stringify(res.body)).not.toContain('public_slot_too_short');
  });

  it('a bot attached to no job gets no slot issue, whatever its estimate', async () => {
    publicSlot.minutes = 45;
    const saved = await save(INT1, BOT_A, { script: S_2710() });
    expect(saved.status, JSON.stringify(saved.body)).toBe(200);
    expect(JSON.stringify(saved.body)).not.toContain('public_slot_too_short');
  });
});

describe('role checks are unchanged', () => {
  it('a viewer can neither save nor publish (403 or 404), and nothing is written', async () => {
    const revision = bot(BOT_A).draft_revision;
    const saved = await save(VIEWER, BOT_A, { minutes: 'absent' });
    expect([403, 404]).toContain(saved.status);
    const published = await publish(VIEWER, BOT_A);
    expect([403, 404]).toContain(published.status);
    expect(bot(BOT_A).draft_revision).toBe(revision);
    expect(versions(BOT_A)).toEqual([]);
  });

  it('an interviewer saves and publishes any bot, whoever owns it', async () => {
    expect((await save(INT2, BOT_A, { script: S_2700() })).status).toBe(200);
    expect((await publish(INT2, BOT_A)).status).toBe(200);
  });
});
