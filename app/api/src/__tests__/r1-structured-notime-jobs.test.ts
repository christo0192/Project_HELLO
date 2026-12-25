/**
 * No time pressure (orchestrator rulings 2026-12-25, R2.3, R2.5 and R2.8; design notime v1 A9, A11,
 * A16; attack M2, M3, m5): attaching a structured bot to a job and the estimate the bot list shows.
 *
 *   - attach is never refused for length (M2): while public booking is on, a bot whose estimate (of
 *     its latest PUBLISHED version, what candidates get) is longer than the public slot attaches, and
 *     the answer carries the warning `public_slot_too_short` with `{estimate_minutes, slot_minutes}`;
 *     at or under the slot, or with public booking off, there is no such warning; the stored
 *     `max_minutes` plays no part; `bot_longer_than_public_slot` is never answered;
 *   - the bot list (which the web's job picker reads) shows the estimate of what candidates get: the
 *     published version's for a live bot, the draft's for a bot never published (m5: one number, one
 *     meaning);
 *   - role checks unchanged: a viewer cannot attach.
 *
 * Which tests wait for the new API (fail on main 8b6f4fee8, by design): every test whose name starts
 * with "NEW:". Every other test states a rule that holds today and must keep holding.
 *
 * ═════════════════════════════════════════════════════════════════════════════════════════════
 *  ASSUMED NAMES AND SHAPES (the rulings fix the code and the two numbers; the rest is assumed)
 *
 *  J1. A successful attach keeps today's 201 {tied, unchanged, replaced_bot_id}; the warning is read
 *      leniently: the text `public_slot_too_short` appears in the body AND some object in the body
 *      carries `estimate_minutes` and `slot_minutes` with the expected numbers (for example
 *      `warnings: [{code, estimate_minutes, slot_minutes}]` or `warning: {...}`).
 *  J2. `booked_before_attach` (R2.5, only if the builder found no cheap re-create path) is optional
 *      here: when present it must be a non-negative integer.
 *  J3. The list row keeps its field name `estimate_seconds` (the web reads it, lib/lexy-bots.ts) and
 *      that field carries the estimate of what candidates get. If an `estimate_minutes` field is added
 *      it must agree (rounded up).
 *  J4. The public slot is read through getR1MeetPublicConfig() (mocked here as in r1-bots-jobs.test.ts).
 * ═════════════════════════════════════════════════════════════════════════════════════════════
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import request from 'supertest';

vi.mock('../lib/supabase.js', async () => {
  const { botsDb } = await import('./support/r1-bots-fake-db.js');
  return { supabase: botsDb.client, RESUME_BUCKET: 'resumes_v2' };
});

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
import { ScriptV1, type ScriptV1Value } from '../lib/r1/structured/script.js';
import { estimateMinutes, estimateScript } from '../lib/r1/structured/estimate.js';
import { botsDb, type Row } from './support/r1-bots-fake-db.js';
import {
  ADMIN, AUTH, BOT_A, BOT_B, BOT_C, INT1, INT2, JOB_1, JWT, VIEWER, seedBot, seedMapping, seedRound, topic, validScorecard, validScript,
} from './support/r1-bots-fixtures.js';

// ─────────────────────────────────────────────────────────────────────────────────────────────
// Scripts with known estimates (same construction as r1-structured-notime-script.test.ts)
// ─────────────────────────────────────────────────────────────────────────────────────────────

type Kind = 'competency' | 'criteria' | 'open_ended';
type Depth = 'minimal' | 'probing' | 'deep_dive';
const WORDS = ['search', 'billing', 'payments', 'alerts', 'storage', 'routing', 'pricing', 'ranking', 'reports', 'support', 'logging', 'signup'];
const D: [Kind, Depth] = ['competency', 'deep_dive'];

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

/** 2700 s: 45 minutes. */
const S_2700 = () => scriptOf(true, [[D, D], [D, D], [D, D]]);
/** 2710 s: 46 minutes. */
const S_2710 = () => scriptOf(true, [[D, D], [D, D], [D], [D]]);
/** 4500 s: 75 minutes. */
const S_4500 = () => scriptOf(false, [[D, D, D, D], [D, D, D], [D, D, D, ['open_ended', 'probing']]]);
/** The fixture script: 490 s, 9 minutes. */
const SMALL_SECONDS = 490;

// ─────────────────────────────────────────────────────────────────────────────────────────────
// Helpers
// ─────────────────────────────────────────────────────────────────────────────────────────────

const BOT_LONG = 'b0000000-0000-4000-8000-0000000000e1';
const BOT_EXACT = 'b0000000-0000-4000-8000-0000000000e2';
const BOT_TRIMMED = 'b0000000-0000-4000-8000-0000000000e3';
const BOT_HUGE = 'b0000000-0000-4000-8000-0000000000e4';
const BOT_GROWN = 'b0000000-0000-4000-8000-0000000000e5';
const BOT_DRAFT = 'b0000000-0000-4000-8000-0000000000e6';
const ROUND_BOOKED = 'f0000000-0000-4000-8000-0000000000e1';

function errorCode(body: any): string | undefined {
  if (typeof body?.error === 'string') return body.error;
  if (typeof body?.error?.code === 'string') return body.error.code;
  if (typeof body?.code === 'string') return body.code;
  return undefined;
}
function objectsIn(value: unknown, out: Row[] = []): Row[] {
  if (Array.isArray(value)) value.forEach((item) => objectsIn(item, out));
  else if (value !== null && typeof value === 'object') {
    out.push(value as Row);
    Object.values(value as Row).forEach((item) => objectsIn(item, out));
  }
  return out;
}
/** The slot warning's numbers in an attach answer (J1), or null when the body carries none. */
function slotWarning(body: unknown): { estimate_minutes: unknown; slot_minutes: unknown } | null {
  const found = objectsIn(body).find((o) => 'estimate_minutes' in o && 'slot_minutes' in o);
  return found ? { estimate_minutes: found.estimate_minutes, slot_minutes: found.slot_minutes } : null;
}

function appFor(user: AuthUser) {
  return createApp({
    nodeEnv: 'test', webOrigin: 'http://localhost:5173',
    authDeps: { getUser: mockAuthGetUser(user, JWT) }, auditSinkOverride: async () => {},
  });
}
const attach = (botId: string, user: AuthUser = ADMIN) =>
  request(appFor(user)).post(`/api/r1-bots/${botId}/jobs`).set(AUTH).send({ external_job_id: JOB_1 });
function bot(id: string): Row { return botsDb.rows('r1_bots').find((b) => b.id === id) as Row; }
function liveAttachments(): Row[] { return botsDb.rows('r1_bot_job_attachments').filter((a) => a.external_job_id === JOB_1 && a.detached_at == null); }

/** A live bot published with `published`, whose draft is now `draft` (not published). */
function seedLive(tables: Record<string, Row[]>, id: string, name: string, published: ScriptV1Value, draft: ScriptV1Value = published, maxMinutes = 30): void {
  const row = seedBot(tables, { id, owner: INT1.id, name, status: 'live', script: published, settings: { max_minutes: maxMinutes } });
  row.draft_script = draft;
  row.draft_scorecard = validScorecard(draft);
}

beforeEach(() => {
  publicSlot.minutes = null;
  const tables: Record<string, Row[]> = { audit_events: [] };
  seedLive(tables, BOT_LONG, 'Long screen', S_2710());
  seedLive(tables, BOT_EXACT, 'Exact screen', S_2700());
  seedLive(tables, BOT_TRIMMED, 'Trimmed screen', S_2710(), validScript());
  seedLive(tables, BOT_HUGE, 'Huge screen', S_4500());
  seedLive(tables, BOT_GROWN, 'Grown screen', validScript(), S_4500());
  seedBot(tables, { id: BOT_DRAFT, owner: INT2.id, name: 'Never published', status: 'draft', script: S_2700() });
  seedBot(tables, { id: BOT_A, owner: INT1.id, name: 'Small screen', status: 'live' });
  seedBot(tables, { id: BOT_B, owner: INT2.id, name: 'Data screen', status: 'live' });
  seedBot(tables, { id: BOT_C, owner: INT1.id, name: 'Spare screen', status: 'draft' });
  seedMapping(tables, JOB_1, { kind: 'r1_interview', status: 'enabled' });
  seedRound(tables, ROUND_BOOKED, JOB_1);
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

describe('attach is never refused for length (R2.3, attack M2)', () => {
  it('sanity: the published estimates are 46, 45, 46 (draft 9), 75 and 9 minutes', () => {
    const minutesOf = (id: string) => {
      const version = botsDb.rows('r1_bot_versions').find((v) => v.id === bot(id).latest_version_id)!;
      return estimateMinutes(estimateScript(version.script as ScriptV1Value).total_seconds);
    };
    expect([BOT_LONG, BOT_EXACT, BOT_TRIMMED, BOT_HUGE, BOT_A].map(minutesOf)).toEqual([46, 45, 46, 75, 9]);
    expect(estimateScript(validScript()).total_seconds).toBe(SMALL_SECONDS);
  });

  it('NEW: 46 minutes against a 45-minute slot attaches (201) and carries public_slot_too_short with {estimate_minutes: 46, slot_minutes: 45}', async () => {
    publicSlot.minutes = 45;
    const res = await attach(BOT_LONG);
    expect(res.status, JSON.stringify(res.body)).toBe(201);
    expect(errorCode(res.body)).not.toBe('bot_longer_than_public_slot');
    expect(res.body.tied).toBe(1);
    expect(liveAttachments().map((a) => a.bot_id)).toEqual([BOT_LONG]);
    expect(JSON.stringify(res.body)).toContain('public_slot_too_short');
    expect(slotWarning(res.body)).toEqual({ estimate_minutes: 46, slot_minutes: 45 });
    if (res.body.booked_before_attach !== undefined) {
      expect(Number.isInteger(res.body.booked_before_attach) && res.body.booked_before_attach >= 0).toBe(true);
    }
  });

  it('NEW: the warning reads the PUBLISHED version (46 minutes) even when the unpublished draft is 9 minutes', async () => {
    publicSlot.minutes = 45;
    const res = await attach(BOT_TRIMMED);
    expect(res.status, JSON.stringify(res.body)).toBe(201);
    expect(slotWarning(res.body)).toEqual({ estimate_minutes: 46, slot_minutes: 45 });
  });

  it('NEW: the stored max_minutes plays no part: a 9-minute bot (column 30) attaches under a 25-minute slot with no warning', async () => {
    publicSlot.minutes = 25;
    const res = await attach(BOT_A);
    expect(res.status, JSON.stringify(res.body)).toBe(201);
    expect(JSON.stringify(res.body)).not.toContain('public_slot_too_short');
    expect(JSON.stringify(res.body)).not.toContain('bot_longer_than_public_slot');
  });

  it('NEW: 75 minutes against a 30-minute slot still attaches, with {estimate_minutes: 75, slot_minutes: 30}', async () => {
    publicSlot.minutes = 30;
    const res = await attach(BOT_HUGE);
    expect(res.status, JSON.stringify(res.body)).toBe(201);
    expect(slotWarning(res.body)).toEqual({ estimate_minutes: 75, slot_minutes: 30 });
  });

  it('exactly the slot (45 minutes) attaches with no slot warning', async () => {
    publicSlot.minutes = 45;
    const res = await attach(BOT_EXACT);
    expect(res.status, JSON.stringify(res.body)).toBe(201);
    expect(JSON.stringify(res.body)).not.toContain('public_slot_too_short');
    expect(slotWarning(res.body)).toBeNull();
  });

  it('public booking off: a 75-minute bot attaches with no slot warning', async () => {
    const res = await attach(BOT_HUGE);
    expect(res.status, JSON.stringify(res.body)).toBe(201);
    expect(JSON.stringify(res.body)).not.toContain('public_slot_too_short');
  });

  it('the other refusals are unchanged: a draft bot is still 409 bot_not_live, nothing attached', async () => {
    publicSlot.minutes = 45;
    const res = await attach(BOT_C);
    expect(res.status).toBe(409);
    expect(errorCode(res.body)).toBe('bot_not_live');
    expect(liveAttachments()).toEqual([]);
  });

  it('a viewer cannot attach (403 or 404), and nothing is attached', async () => {
    const res = await attach(BOT_LONG, VIEWER);
    expect([403, 404]).toContain(res.status);
    expect(liveAttachments()).toEqual([]);
    expect(botsDb.rpcCalls.map((c) => c.fn)).not.toContain('r1_bot_attach_job');
  });
});

describe('the bot list shows the estimate of what candidates get (R2.8, attack m5)', () => {
  async function listRows(user: AuthUser = INT1): Promise<Map<string, Row>> {
    const res = await request(appFor(user)).get('/api/r1-bots').set(AUTH);
    expect(res.status, JSON.stringify(res.body)).toBe(200);
    return new Map((res.body.bots as Row[]).map((row) => [String(row.id), row]));
  }
  function expectEstimate(row: Row | undefined, seconds: number): void {
    expect(row, 'bot missing from the list').toBeDefined();
    expect(row!.estimate_seconds).toBe(seconds);
    if (row!.estimate_minutes !== undefined) expect(row!.estimate_minutes).toBe(estimateMinutes(seconds));
  }

  it('a bot never published shows its draft\'s estimate', async () => {
    expectEstimate((await listRows()).get(BOT_DRAFT), 2700);
  });

  it('a live bot whose draft equals its published version shows that estimate', async () => {
    expectEstimate((await listRows()).get(BOT_LONG), 2710);
  });

  it('NEW: a live bot with a 9-minute unpublished draft shows its published version\'s 46 minutes (2710 s)', async () => {
    expectEstimate((await listRows()).get(BOT_TRIMMED), 2710);
  });

  it('NEW: a live bot with a 75-minute unpublished draft shows its published version\'s 490 s', async () => {
    expectEstimate((await listRows()).get(BOT_GROWN), SMALL_SECONDS);
  });

  it('a viewer reads the same numbers', async () => {
    const rows = await listRows(VIEWER);
    expect(rows.get(BOT_DRAFT)!.estimate_seconds).toBe(2700);
    expect(rows.get(BOT_LONG)!.estimate_seconds).toBe(2710);
  });
});
