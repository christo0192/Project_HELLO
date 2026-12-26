/**
 * Structured Lexy bots, slice S4: switches, sign-in and who may do what (design v3 sections 1.1,
 * 3.1, 3.2, 8.1; acceptance 9.1 S4 "RBAC mirroring agents ... 401 on every route; builder off 404;
 * /api/me flag" and "go-live, attach and send refused while the interviews switch is off").
 *
 * Drives the REAL app (createApp) over the 0233 fake database (support/r1-bots-fake-db.ts), so it
 * holds whatever store the builder chose, as long as it writes through the Supabase client.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import request from 'supertest';

vi.mock('../lib/supabase.js', async () => {
  const { botsDb } = await import('./support/r1-bots-fake-db.js');
  return { supabase: botsDb.client, RESUME_BUCKET: 'resumes_v2' };
});

import { createApp } from '../app.js';
import { mockAuthGetUser, type AuthUser } from '../lib/auth.js';
import { MemoryRateLimitStore, setRateLimitStore } from '../lib/rate-limit.js';
import { resetR1DeepseekRunnerForTests } from '../lib/r1/deepseek-runner.js';
import { botsDb, type Row } from './support/r1-bots-fake-db.js';
import {
  ADMIN, AUTH, BOT_A, BOT_B, INT1, INT2, JOB_1, JOB_2, JWT, VIEWER, modelAnswer, seedAttachment, seedBot, seedMapping,
  seedRound, stubModel, validScorecard, validScript, validSettings,
} from './support/r1-bots-fixtures.js';

// ═════════════════════════════════════════════════════════════════════════════════════════════
//  ASSUMED NAMES AND SHAPES (the design does not fix these; align with the builder here, once)
//
//  A1. Every route of design 3.2 is mounted at exactly the path the design prints; `:id` is the
//      bot uuid and `:externalJobId` the Ashby job id (taken from the design, listed in ROUTES).
//  A2. Error answers carry their code as `error` (a string) or `error.code`; `errorCode` reads both.
//  A3. What the caller may not do answers 403 OR 404; both are accepted, nothing leaks.
//  A4. Request bodies: PUT draft {revision, script, scorecard, settings:{name, role_name,
//      max_minutes, job_description, candidate_facts}}; publish {revision, go_live}; discard
//      {revision}; status {status:'draft'}; generate/question {topic:{title, kind, requirements},
//      section_goal, role_name, job_description}; generate/levels {topic:{...}, section_goal};
//      attach {external_job_id, replace?}; preview {scorecard}.
//  A5. The model answers JSON; a question as {"question": "..."} (also sent as "text"), levels as
//      the five level keys (also nested under "levels").
//  A6. While the interviews switch is off, GET /suggest answers `bot: null` (a send cannot use a
//      bot then, design 8.1). Read as the most protective option; the design does not say it.
//  A7. Detach stays allowed while the interviews switch is off (8.1 lists go-live, attach and
//      sends; detach with "Give them the mock call" is the documented way to stop one job).
// ═════════════════════════════════════════════════════════════════════════════════════════════

type Method = 'get' | 'post' | 'put' | 'delete';
interface RouteCase { key: string; method: Method; path: (id: string) => string; body?: (id: string) => unknown }

const GEN_TOPIC = { title: 'System design', kind: 'competency', requirements: 'Designs and ships reliable services at scale.' };

/** Design 3.2, every builder route (the internal ledger route has its own suite). */
const ROUTES: RouteCase[] = [
  { key: 'list', method: 'get', path: () => '/api/r1-bots' },
  { key: 'create', method: 'post', path: () => '/api/r1-bots', body: () => ({ name: 'Fresh bot', bot_type: 'structured' }) },
  { key: 'read', method: 'get', path: (id) => `/api/r1-bots/${id}` },
  { key: 'draft', method: 'put', path: (id) => `/api/r1-bots/${id}/draft`, body: (id) => draftBody(id) },
  { key: 'publish', method: 'post', path: (id) => `/api/r1-bots/${id}/publish`, body: (id) => ({ revision: revisionOf(id), go_live: false }) },
  { key: 'discard', method: 'post', path: (id) => `/api/r1-bots/${id}/discard`, body: (id) => ({ revision: revisionOf(id) }) },
  { key: 'status', method: 'post', path: (id) => `/api/r1-bots/${id}/status`, body: () => ({ status: 'draft' }) },
  { key: 'archive', method: 'post', path: (id) => `/api/r1-bots/${id}/archive`, body: () => ({}) },
  { key: 'duplicate', method: 'post', path: (id) => `/api/r1-bots/${id}/duplicate`, body: () => ({}) },
  {
    key: 'generate_question', method: 'post', path: (id) => `/api/r1-bots/${id}/generate/question`,
    body: () => ({ topic: GEN_TOPIC, section_goal: 'Production systems.', role_name: 'Applied AI Engineer', job_description: '' }),
  },
  { key: 'generate_levels', method: 'post', path: (id) => `/api/r1-bots/${id}/generate/levels`, body: () => ({ topic: GEN_TOPIC, section_goal: 'Production systems.' }) },
  { key: 'jobs', method: 'get', path: (id) => `/api/r1-bots/${id}/jobs` },
  { key: 'attach', method: 'post', path: (id) => `/api/r1-bots/${id}/jobs`, body: () => ({ external_job_id: JOB_2 }) },
  { key: 'booked', method: 'get', path: () => `/api/r1-bots/jobs/${JOB_1}/booked` },
  { key: 'detach', method: 'delete', path: (id) => `/api/r1-bots/${id}/jobs/${JOB_1}?keep_booked=1` },
  { key: 'job_options', method: 'get', path: () => '/api/r1-bots/job-options' },
  { key: 'history', method: 'get', path: (id) => `/api/r1-bots/${id}/history` },
  { key: 'calibration', method: 'get', path: (id) => `/api/r1-bots/${id}/calibration?limit=50` },
  { key: 'preview', method: 'post', path: (id) => `/api/r1-bots/${id}/calibration/preview`, body: () => ({ scorecard: validScorecard() }) },
  { key: 'suggest', method: 'get', path: () => `/api/r1-bots/suggest?candidate_id=${CANDIDATE_OWN}` },
];

function errorCode(body: any): string | undefined {
  if (typeof body?.error === 'string') return body.error;
  if (typeof body?.error?.code === 'string') return body.error.code;
  if (typeof body?.code === 'string') return body.code;
  return undefined;
}

function draftBody(id: string): Row {
  const script = validScript();
  return { revision: revisionOf(id), script, scorecard: validScorecard(script), settings: validSettings({ name: botsDb.rows('r1_bots').find((b) => b.id === id)?.name ?? 'Bot' }) };
}
function revisionOf(id: string): number { return (botsDb.rows('r1_bots').find((b) => b.id === id)?.draft_revision as number | undefined) ?? 1; }

// ═════════════════════════════════════════════════════════════════════════════════════════════

const CANDIDATE_OWN = 'd0000000-0000-4000-8000-000000000001';
const CANDIDATE_OTHER = 'd0000000-0000-4000-8000-000000000002';
const ROLE_R1 = 'e0000000-0000-4000-8000-000000000001';

const audits: unknown[] = [];

function appFor(user: AuthUser) {
  return createApp({
    nodeEnv: 'test',
    webOrigin: 'http://localhost:5173',
    authDeps: { getUser: mockAuthGetUser(user, JWT) },
    auditSinkOverride: async (entry) => { audits.push(entry); },
  });
}

function send(app: ReturnType<typeof createApp>, route: RouteCase, id: string, auth = true) {
  const path = route.path(id);
  let req = route.method === 'get' ? request(app).get(path)
    : route.method === 'post' ? request(app).post(path)
      : route.method === 'put' ? request(app).put(path) : request(app).delete(path);
  if (auth) req = req.set(AUTH);
  return route.body ? req.send(route.body(id) as object) : req;
}

function world(): Record<string, Row[]> {
  const tables: Record<string, Row[]> = {
    candidates: [
      { id: CANDIDATE_OWN, owner_id: INT1.id, status: 'new', decision_use_blocked_at: null, name: 'Own Candidate' },
      { id: CANDIDATE_OTHER, owner_id: INT2.id, status: 'new', decision_use_blocked_at: null, name: 'Other Candidate' },
    ],
    roles: [{ id: ROLE_R1, interview_kind: 'sales_r1' }],
    r1_settings: [{ singleton: true, enabled: true, paused: false, advance_threshold: 65, hold_threshold: 45, livekit_target: 'cloud' }],
    audit_events: [],
  };
  seedBot(tables, { id: BOT_A, owner: INT1.id, name: 'Bot A of interviewer one', status: 'draft' });
  seedBot(tables, { id: BOT_B, owner: INT2.id, name: 'Bot B of interviewer two', status: 'live' });
  seedMapping(tables, JOB_1);
  seedMapping(tables, JOB_2);
  seedAttachment(tables, BOT_B, JOB_1);
  seedRound(tables, 'f0000000-0000-4000-8000-000000000001', JOB_1, { r1_bot_id: BOT_B, r1_bot_tie_source: 'job' });
  return tables;
}

function snapshot(): string {
  return JSON.stringify({ bots: botsDb.rows('r1_bots'), versions: botsDb.rows('r1_bot_versions'), attachments: botsDb.rows('r1_bot_job_attachments'), rounds: botsDb.rows('interview_rounds') });
}

const QUESTION = 'How did you keep that service reliable when traffic grew?';
const LEVELS = { strong_no: 'No relevant work.', no: 'Little relevant work.', mixed: 'Some relevant work.', yes: 'Clear relevant work.', strong_yes: 'Deep relevant work.' };

beforeEach(() => {
  botsDb.reset(world());
  audits.length = 0;
  setRateLimitStore(new MemoryRateLimitStore());
  resetR1DeepseekRunnerForTests();
  vi.stubEnv('R1_ENABLED', 'true');
  vi.stubEnv('R1_STRUCTURED_BUILDER', 'on');
  vi.stubEnv('R1_STRUCTURED_INTERVIEWS', 'on');
  vi.stubEnv('RATE_LIMIT_IP', '100000');
  vi.stubEnv('RATE_LIMIT_DEFAULT', '100000');
  vi.stubEnv('DEEPSEEK_API_KEY', 'test-key-not-real');
  stubModel([() => modelAnswer(JSON.stringify({ question: QUESTION, text: QUESTION, ...LEVELS, levels: LEVELS }))]);
});

afterEach(() => {
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
});

// ─────────────────────────────────────────────────────────────────────────────────────────────

describe('the builder switch (R1_STRUCTURED_BUILDER, design 3.1)', () => {
  it.each(ROUTES.map((r) => [r.key, r] as const))('off: %s answers 404 not_enabled and touches nothing', async (_key, route) => {
    vi.stubEnv('R1_STRUCTURED_BUILDER', 'off');
    const before = snapshot();
    const res = await send(appFor(ADMIN), route, BOT_A);
    expect(res.status).toBe(404);
    expect(JSON.stringify(res.body)).toContain('not_enabled');
    expect(botsDb.rpcCalls.filter((c) => c.fn.startsWith('r1_bot') || c.fn.startsWith('r1_structured'))).toEqual([]);
    expect(snapshot()).toBe(before);
  });

  it.each([undefined, '', 'staff', 'true', 'yes', '1'])('unset or any value but "on" (%s) reads off', async (value) => {
    if (value === undefined) vi.stubEnv('R1_STRUCTURED_BUILDER', undefined as unknown as string);
    else vi.stubEnv('R1_STRUCTURED_BUILDER', value);
    const res = await request(appFor(ADMIN)).get('/api/r1-bots').set(AUTH);
    expect(res.status).toBe(404);
  });

  it('" ON " (trimmed, any case) reads on', async () => {
    vi.stubEnv('R1_STRUCTURED_BUILDER', ' ON ');
    const res = await request(appFor(ADMIN)).get('/api/r1-bots').set(AUTH);
    expect(res.status).toBe(200);
  });

  it('/api/me says lexy_bots only when the builder is on, and only for an interviewer or admin', async () => {
    vi.stubEnv('R1_STRUCTURED_BUILDER', 'off');
    for (const user of [ADMIN, INT1, VIEWER]) {
      const res = await request(appFor(user)).get('/api/me').set(AUTH);
      expect(res.status).toBe(200);
      expect(res.body).not.toHaveProperty('lexy_bots');
    }
    vi.stubEnv('R1_STRUCTURED_BUILDER', 'on');
    expect((await request(appFor(ADMIN)).get('/api/me').set(AUTH)).body.lexy_bots).toBe(true);
    expect((await request(appFor(INT1)).get('/api/me').set(AUTH)).body.lexy_bots).toBe(true);
    const viewer = await request(appFor(VIEWER)).get('/api/me').set(AUTH);
    expect(viewer.body).not.toHaveProperty('lexy_bots');
  });

  it('/api/me with the builder off has no key of the builder (R1 runs here, so it says r1)', async () => {
    vi.stubEnv('R1_STRUCTURED_BUILDER', 'off');
    const res = await request(appFor(INT1)).get('/api/me').set(AUTH);
    expect(Object.keys(res.body).sort()).toEqual(['active', 'email', 'legacyBrowserScreeningEnabled', 'principal', 'r1', 'role', 'userId']);
  });
});

describe('sign-in (401 on every route)', () => {
  it.each(ROUTES.map((r) => [r.key, r] as const))('%s without a session answers 401 (builder on)', async (_key, route) => {
    const before = snapshot();
    const res = await send(appFor(ADMIN), route, BOT_A, false);
    expect(res.status).toBe(401);
    expect(snapshot()).toBe(before);
  });

  it.each(ROUTES.map((r) => [r.key, r] as const))('%s without a session answers 401 (builder off)', async (_key, route) => {
    vi.stubEnv('R1_STRUCTURED_BUILDER', 'off');
    const res = await send(appFor(ADMIN), route, BOT_A, false);
    expect(res.status).toBe(401);
  });

  it('a wrong bearer token is 401 too', async () => {
    const res = await request(appFor(ADMIN)).get('/api/r1-bots').set({ Authorization: 'Bearer not-the-token' });
    expect(res.status).toBe(401);
  });
});

// ─────────────────────────────────────────────────────────────────────────────────────────────
// The role matrix, mirroring agents (design 1.1 step 1 and rulings Q12/Q18, changed by the owner's
// ruling of 2026-12-23, M056): an admin and an interviewer read and edit every bot, whoever owns it,
// and attach it to jobs; a viewer reads every bot and writes nothing. Suggest: interviewer and above.
// ─────────────────────────────────────────────────────────────────────────────────────────────

type Expect = 'allow' | 'deny';
/** An interviewer and an admin whom the seeded rows do not name: they own nothing and made nothing. */
const NEWCOMER: AuthUser = { ...INT1, id: 'a0000000-0000-4000-8000-0000000000aa', email: 'int.new@example.com' };
const NEW_ADMIN: AuthUser = { ...ADMIN, id: 'a0000000-0000-4000-8000-0000000000ab', email: 'admin.new@example.com' };
const VIEWER_READS = ['list', 'read', 'history'];

function matrix(): Array<[string, AuthUser, string, Expect]> {
  const rows: Array<[string, AuthUser, string, Expect]> = [];
  for (const route of ROUTES) {
    const k = route.key;
    // viewer
    rows.push([k, VIEWER, BOT_B, VIEWER_READS.includes(k) ? 'allow' : 'deny']);
    // interviewer on own bot A, and on another interviewer's bot B: every route, as an admin
    rows.push([k, INT1, BOT_A, 'allow']);
    rows.push([k, INT1, BOT_B, 'allow']);
    // admin on another's bot
    rows.push([k, ADMIN, BOT_B, 'allow']);
  }
  return rows;
}

describe('who may do what (agents rules)', () => {
  it.each(matrix().map(([k, u, id, e]) => [`${k} as ${u.appRole}${u === INT1 ? (id === BOT_A ? ' on own bot' : " on another's bot") : ''}`, k, u, id, e] as const))(
    '%s',
    async (_name, key, user, botId, expected) => {
      const route = ROUTES.find((r) => r.key === key) as RouteCase;
      const before = snapshot();
      const res = await send(appFor(user), route, botId);
      if (expected === 'allow') {
        expect([401, 403, 404], `${key} answered ${res.status} ${JSON.stringify(res.body)}`).not.toContain(res.status);
        expect(res.status).toBeLessThan(500);
      } else {
        expect([403, 404], `${key} answered ${res.status} ${JSON.stringify(res.body)}`).toContain(res.status);
        // Nothing changed and nothing of the hidden bot leaked.
        expect(snapshot()).toBe(before);
        expect(JSON.stringify(res.body)).not.toContain('Bot B of interviewer two');
        expect(botsDb.rpcCalls.filter((c) => c.fn.startsWith('r1_bot'))).toEqual([]);
      }
      expect(botsDb.violations).toEqual([]);
    },
  );

  it.each(ROUTES.map((r) => [r.key, r] as const))("%s on another's bot: an interviewer gets the admin's answer and leaves the database as the admin does; the bots keep their owners", async (_key, route) => {
    const run = async (user: AuthUser) => {
      botsDb.reset(world());
      resetR1DeepseekRunnerForTests();
      setRateLimitStore(new MemoryRateLimitStore());
      const known = new Set(botsDb.rows('r1_bots').map((b) => b.id));
      const res = await send(appFor(user), route, BOT_B);
      expect(botsDb.violations).toEqual([]);
      expect(botsDb.rows('r1_bots').filter((b) => known.has(b.id)).map((b) => [b.id, b.owner_id])).toEqual([[BOT_A, INT1.id], [BOT_B, INT2.id]]);
      // A bot made by the call belongs to whoever made it.
      for (const made of botsDb.rows('r1_bots').filter((b) => !known.has(b.id))) expect(made.owner_id).toBe(user.id);
      // Compared with the caller, fresh ids and the clock taken out.
      const plain = (v: unknown) => JSON.stringify(v).replaceAll(user.id, '<caller>')
        .replace(/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/gi, (id) => (/-4000-8000-/.test(id) ? id : '<new>'))
        .replace(/\b([st])_(?!sect0|core0|wrap0)[0-9a-z]{10}\b/g, '$1_<new>')
        .replace(/\d{4}-\d\d-\d\dT[\d:.]+(?:Z|[+-]\d\d:\d\d)/g, '<time>');
      return { status: res.status, body: plain(res.body), after: plain(JSON.parse(snapshot())) };
    };
    const admin = await run(NEW_ADMIN);
    expect(admin.status).toBeLessThan(500);
    expect(await run(NEWCOMER)).toEqual(admin);
  });

  it('can_edit is true for an admin and an interviewer on every bot, and false for a viewer', async () => {
    for (const [user, want] of [[ADMIN, true], [INT1, true], [INT2, true], [VIEWER, false]] as const) {
      const list = await request(appFor(user)).get('/api/r1-bots').set(AUTH);
      expect((list.body.bots as Row[]).map((b) => b.can_edit), user.id).toEqual([want, want]);
      for (const id of [BOT_A, BOT_B]) expect((await request(appFor(user)).get(`/api/r1-bots/${id}`).set(AUTH)).body.can_edit, `${user.id} ${id}`).toBe(want);
    }
  });

  it('the list: an interviewer, a viewer and an admin see every bot', async () => {
    const names = async (user: AuthUser) => {
      const res = await request(appFor(user)).get('/api/r1-bots').set(AUTH);
      expect(res.status).toBe(200);
      return (res.body.bots as Row[]).map((b) => b.id).sort();
    };
    expect(await names(INT1)).toEqual([BOT_A, BOT_B].sort());
    expect(await names(INT2)).toEqual([BOT_A, BOT_B].sort());
    expect(await names(VIEWER)).toEqual([BOT_A, BOT_B].sort());
    expect(await names(ADMIN)).toEqual([BOT_A, BOT_B].sort());
  });

  it('the list carries the built-in mock call and the small-talk switch (design 3.2)', async () => {
    const res = await request(appFor(VIEWER)).get('/api/r1-bots').set(AUTH);
    expect(res.body.roleplay).toMatchObject({ built_in: true });
    expect(typeof res.body.roleplay.name).toBe('string');
    // The API cannot read the voice app's small-talk setting, so `null` (unknown) is a valid answer.
    expect([true, false, null]).toContain(res.body.small_talk_on);
  });

  it('archived bots are hidden unless ?archived=1', async () => {
    seedBot(botsDb.tables, { id: 'b0000000-0000-4000-8000-0000000000ee', owner: INT1.id, name: 'Old archived bot', status: 'archived' });
    const plain = await request(appFor(ADMIN)).get('/api/r1-bots').set(AUTH);
    expect((plain.body.bots as Row[]).map((b) => b.name)).not.toContain('Old archived bot');
    const all = await request(appFor(ADMIN)).get('/api/r1-bots?archived=1').set(AUTH);
    expect((all.body.bots as Row[]).map((b) => b.name)).toContain('Old archived bot');
  });

  it('a new bot belongs to its creator (interviewer), never to anyone the body names', async () => {
    const res = await request(appFor(INT1)).post('/api/r1-bots').set(AUTH).send({ name: 'Mine', bot_type: 'structured', owner_id: INT2.id });
    expect([201, 400]).toContain(res.status);
    if (res.status === 201) {
      const row = botsDb.rows('r1_bots').find((b) => b.name === 'Mine') as Row;
      expect(row.owner_id).toBe(INT1.id);
    }
  });

  it.each([['their own bot', BOT_A], ["another's bot", BOT_B]])('a duplicate of %s made by an interviewer belongs to that interviewer', async (_whose, source) => {
    const res = await request(appFor(INT1)).post(`/api/r1-bots/${source}/duplicate`).set(AUTH).send({});
    expect(res.status).toBe(201);
    const copy = botsDb.rows('r1_bots').find((b) => b.id !== BOT_A && b.id !== BOT_B) as Row;
    expect(copy.owner_id).toBe(INT1.id);
    expect(copy.status).toBe('draft');
  });
});

// ─────────────────────────────────────────────────────────────────────────────────────────────
// The interviews switch (R1_STRUCTURED_INTERVIEWS, design 8.1): off refuses go-live, attach and a
// send with a bot; it never strands anything already tied.
// ─────────────────────────────────────────────────────────────────────────────────────────────

describe('the interviews switch off (design 8.1)', () => {
  beforeEach(() => { vi.stubEnv('R1_STRUCTURED_INTERVIEWS', 'off'); });

  it('go-live is refused with 409 structured_off; nothing is published', async () => {
    const before = snapshot();
    const res = await request(appFor(INT1)).post(`/api/r1-bots/${BOT_A}/publish`).set(AUTH).send({ revision: revisionOf(BOT_A), go_live: true });
    expect(res.status).toBe(409);
    expect(errorCode(res.body)).toBe('structured_off');
    expect(snapshot()).toBe(before);
    expect(botsDb.rpcCalls.map((c) => c.fn)).not.toContain('r1_bot_publish');
  });

  it('publishing a draft bot WITHOUT going live still works (it reaches no candidate)', async () => {
    const res = await request(appFor(INT1)).post(`/api/r1-bots/${BOT_A}/publish`).set(AUTH).send({ revision: revisionOf(BOT_A), go_live: false });
    expect(res.status).toBe(200);
    const bot = botsDb.rows('r1_bots').find((b) => b.id === BOT_A) as Row;
    expect(bot.status).toBe('draft');
  });

  it('attach is refused with 409 structured_off before the database is asked', async () => {
    const before = snapshot();
    const res = await request(appFor(ADMIN)).post(`/api/r1-bots/${BOT_B}/jobs`).set(AUTH).send({ external_job_id: JOB_2 });
    expect(res.status).toBe(409);
    expect(errorCode(res.body)).toBe('structured_off');
    expect(botsDb.rpcCalls.map((c) => c.fn)).not.toContain('r1_bot_attach_job');
    expect(snapshot()).toBe(before);
  });

  it('detach still works, so one job can be given back the mock call (A7)', async () => {
    const res = await request(appFor(ADMIN)).delete(`/api/r1-bots/${BOT_B}/jobs/${JOB_1}?keep_booked=0`).set(AUTH);
    expect(res.status).toBe(200);
    expect(res.body).toMatchObject({ untied: 1 });
  });

  it('a dashboard send that names a bot makes today\'s call, byte for byte, and ties nothing', async () => {
    const res = await request(appFor(INT1)).post(`/api/candidates/${CANDIDATE_OWN}/interview-rounds`).set(AUTH)
      .send({ india_location_attested: true, r1_bot_id: BOT_B });
    expect(res.status).toBe(201);
    const fns = botsDb.rpcCalls.map((c) => c.fn);
    expect(fns).toContain('r1_send_round');
    expect(fns).not.toContain('r1_send_round_with_bot');
    const call = botsDb.rpcCalls.find((c) => c.fn === 'r1_send_round') as { args: Row };
    expect(Object.keys(call.args).sort()).toEqual([
      'p_candidate_id', 'p_candidate_status_at_send', 'p_created_by', 'p_expires_at', 'p_link_token_digest', 'p_role_id',
    ]);
    const round = botsDb.rows('interview_rounds').find((r) => r.candidate_id === CANDIDATE_OWN) as Row;
    expect(round.r1_bot_id).toBeNull();
    expect(round.r1_bot_tie_source).toBeNull();
  });

  it('suggest offers no bot while sends cannot use one (A6)', async () => {
    const res = await request(appFor(INT1)).get(`/api/r1-bots/suggest?candidate_id=${CANDIDATE_OWN}`).set(AUTH);
    expect(res.status).toBe(200);
    expect(res.body.bot).toBeNull();
  });

  it('a round already tied to a bot keeps its tie (off never strands a booked candidate)', async () => {
    await request(appFor(ADMIN)).get('/api/r1-bots').set(AUTH);
    const round = botsDb.rows('interview_rounds')[0] as Row;
    expect(round.r1_bot_id).toBe(BOT_B);
    expect(round.r1_bot_tie_source).toBe('job');
    expect(botsDb.violations).toEqual([]);
  });
});
