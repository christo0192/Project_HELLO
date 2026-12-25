/**
 * Structured Lexy bots, slice S4: bots on Ashby jobs (design v3 sections 1.1 step 8, 2.6, 3.2, 5.9
 * row 8, 8.1; acceptance 9.1 S4 "replace and keep-booked detach"). No time pressure (rulings R2.3):
 * a bot whose estimate is longer than the public slot is attached and published with a warning.
 *
 * The attach and detach themselves are r1_bot_attach_job / r1_bot_detach_job (0233); the fake
 * database ties and unties rounds exactly as the SQL does, so these tests pin what the API asks the
 * database (arguments, refusals before the call) and how it answers.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import request from 'supertest';

vi.mock('../lib/supabase.js', async () => {
  const { botsDb } = await import('./support/r1-bots-fake-db.js');
  return { supabase: botsDb.client, RESUME_BUCKET: 'resumes_v2' };
});

// The public booking slot (lib/r1/meet/config.ts, 30..60 minutes) is longer than the seeded bot's
// 9-minute estimate with a valid configuration, so the slot rule is driven by replacing the public
// config readers with a fixed "on" config for the tests that need it.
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
import { syncScorecard, type ScorecardV1Value } from '../lib/r1/structured/scorecard.js';
import type { ScriptV1Value } from '../lib/r1/structured/script.js';
import { botsDb, type Row } from './support/r1-bots-fake-db.js';
import {
  ADMIN, AUTH, BOT_A, BOT_B, BOT_C, INT1, INT2, JOB_1, JOB_2, JOB_UNMAPPED, JWT, seedAttachment, seedBot, seedMapping, seedRound,
  validSettings,
} from './support/r1-bots-fixtures.js';

// ═════════════════════════════════════════════════════════════════════════════════════════════
//  ASSUMED NAMES AND SHAPES (the design does not fix these; align with the builder here, once)
//
//  J1. POST /:id/jobs {external_job_id, replace?} answers 201 {tied:n}; attaching the same bot
//      again answers 200 or 201 with tied 0 and adds no attachment.
//  J2. DELETE /:id/jobs/:externalJobId?keep_booked=1|0 answers 200 {kept, untied}; the route passes
//      the URL's bot as p_expected_bot_id, so a job attached to another bot answers 409 (bot_mismatch)
//      or 404 and stays attached. A job with no attachment answers 404 or 409.
//  J3. GET /jobs/:externalJobId/booked answers {booked:n}.
//  J4. GET /:id/jobs lists the bot's live attachments with the job's mapping kind and status; GET
//      /job-options lists live jobs of both kinds with their current interview. Read leniently:
//      the job ids, kinds and the attached bot id appear in the answer.
//  J5. The public slot is read through getR1MeetPublicConfig() and r1MeetPublicActive(); the slot
//      length is `slot.slotMinutes`. Longer than the slot is a warning (public_slot_too_short), never a
//      refusal (no time pressure, rulings R2.3).
//  J6. Error answers carry their code as `error` or `error.code` (`errorCode`).
// ═════════════════════════════════════════════════════════════════════════════════════════════

function errorCode(body: any): string | undefined {
  if (typeof body?.error === 'string') return body.error;
  if (typeof body?.error?.code === 'string') return body.error.code;
  if (typeof body?.code === 'string') return body.code;
  return undefined;
}

const ROUND_J1_UNTIED = 'f0000000-0000-4000-8000-000000000001';
const ROUND_J1_STARTED = 'f0000000-0000-4000-8000-000000000002';
const ROUND_J1_PINNED = 'f0000000-0000-4000-8000-000000000003';
const ROUND_J1_SEND_TIED = 'f0000000-0000-4000-8000-000000000004';
const ROUND_J2_UNTIED = 'f0000000-0000-4000-8000-000000000005';
const ROUND_J1_EXPIRED = 'f0000000-0000-4000-8000-000000000006';
const ROUND_J1_UNTIED_2 = 'f0000000-0000-4000-8000-000000000007';
const BOT_DRAFT = 'b0000000-0000-4000-8000-0000000000d1';
const BOT_ARCHIVED = 'b0000000-0000-4000-8000-0000000000d2';

function appFor(user: AuthUser) {
  return createApp({
    nodeEnv: 'test', webOrigin: 'http://localhost:5173',
    authDeps: { getUser: mockAuthGetUser(user, JWT) }, auditSinkOverride: async () => {},
  });
}
const attach = (botId: string, body: Row) => request(appFor(ADMIN)).post(`/api/r1-bots/${botId}/jobs`).set(AUTH).send(body);
const detach = (botId: string, job: string, keep?: '0' | '1') =>
  request(appFor(ADMIN)).delete(`/api/r1-bots/${botId}/jobs/${job}${keep === undefined ? '' : `?keep_booked=${keep}`}`).set(AUTH);
function round(id: string): Row { return botsDb.rows('interview_rounds').find((r) => r.id === id) as Row; }
function liveAttachments(job: string): Row[] { return botsDb.rows('r1_bot_job_attachments').filter((a) => a.external_job_id === job && a.detached_at == null); }
function bot(id: string): Row { return botsDb.rows('r1_bots').find((b) => b.id === id) as Row; }

beforeEach(() => {
  publicSlot.minutes = null;
  const tables: Record<string, Row[]> = { audit_events: [] };
  seedBot(tables, { id: BOT_A, owner: INT1.id, name: 'Applied AI screen', status: 'live' });
  seedBot(tables, { id: BOT_B, owner: INT2.id, name: 'Data screen', status: 'live' });
  seedBot(tables, { id: BOT_C, owner: INT1.id, name: 'Short screen', status: 'live', settings: { max_minutes: 20 } });
  seedBot(tables, { id: BOT_DRAFT, owner: INT1.id, name: 'Still a draft', status: 'draft' });
  seedBot(tables, { id: BOT_ARCHIVED, owner: INT1.id, name: 'Gone', status: 'archived' });
  seedMapping(tables, JOB_1, { kind: 'r1_interview', status: 'enabled' });
  seedMapping(tables, JOB_2, { kind: 'screening', status: 'paused' });
  seedMapping(tables, 'ashby-job-archived', { archived_at: '2026-11-30T00:00:00.000Z' });
  seedRound(tables, ROUND_J1_UNTIED, JOB_1);
  seedRound(tables, ROUND_J1_UNTIED_2, JOB_1);
  seedRound(tables, ROUND_J1_STARTED, JOB_1, { starts_used: 1, status: 'in_progress' });
  seedRound(tables, ROUND_J1_PINNED, JOB_1, { r1_bot_id: BOT_B, r1_bot_version_id: 'c0000000-0000-4000-8000-00000000000b', r1_bot_resolved_at: '2026-12-20T10:00:00.000Z' });
  seedRound(tables, ROUND_J1_SEND_TIED, JOB_1, { r1_bot_id: BOT_C, r1_bot_tie_source: 'send' });
  seedRound(tables, ROUND_J1_EXPIRED, JOB_1, { expires_at: '2020-01-01T00:00:00.000Z' });
  seedRound(tables, ROUND_J2_UNTIED, JOB_2);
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

describe('attach (design 2.6, 1.1 step 8)', () => {
  it('201 {tied}: ties the job\'s booked, unstarted, live rounds to the bot, and nothing else', async () => {
    const res = await attach(BOT_A, { external_job_id: JOB_1 });
    expect(res.status).toBe(201);
    expect(res.body.tied).toBe(2);
    expect(round(ROUND_J1_UNTIED)).toMatchObject({ r1_bot_id: BOT_A, r1_bot_tie_source: 'job' });
    expect(round(ROUND_J1_UNTIED_2)).toMatchObject({ r1_bot_id: BOT_A, r1_bot_tie_source: 'job' });
    expect(round(ROUND_J1_STARTED).r1_bot_id).toBeNull();
    expect(round(ROUND_J1_EXPIRED).r1_bot_id).toBeNull();
    expect(round(ROUND_J1_PINNED).r1_bot_id).toBe(BOT_B);
    expect(round(ROUND_J1_SEND_TIED)).toMatchObject({ r1_bot_id: BOT_C, r1_bot_tie_source: 'send' });
    expect(round(ROUND_J2_UNTIED).r1_bot_id).toBeNull();
    const call = botsDb.rpcCalls.find((c) => c.fn === 'r1_bot_attach_job') as { args: Row };
    expect(call.args).toMatchObject({ p_bot_id: BOT_A, p_external_job_id: JOB_1, p_actor: ADMIN.id });
    expect(call.args.p_replace ?? false).toBe(false);
    expect(typeof call.args.p_job_label).toBe('string');
    expect(liveAttachments(JOB_1).map((a) => a.bot_id)).toEqual([BOT_A]);
    expect(botsDb.violations).toEqual([]);
  });

  it('the same bot again changes nothing (no second attachment, tied 0)', async () => {
    await attach(BOT_A, { external_job_id: JOB_1 });
    const again = await attach(BOT_A, { external_job_id: JOB_1 });
    expect([200, 201]).toContain(again.status);
    expect(again.body.tied ?? 0).toBe(0);
    expect(botsDb.rows('r1_bot_job_attachments').filter((a) => a.external_job_id === JOB_1)).toHaveLength(1);
  });

  it('another bot without replace: 409 job_has_bot; the first stays attached and the ties stay', async () => {
    await attach(BOT_A, { external_job_id: JOB_1 });
    const res = await attach(BOT_B, { external_job_id: JOB_1 });
    expect(res.status).toBe(409);
    expect(errorCode(res.body)).toBe('job_has_bot');
    expect(liveAttachments(JOB_1).map((a) => a.bot_id)).toEqual([BOT_A]);
    expect(round(ROUND_J1_UNTIED).r1_bot_id).toBe(BOT_A);
  });

  it('replace: the old bot is detached, its job ties move to the new bot; send ties and pins never move', async () => {
    await attach(BOT_A, { external_job_id: JOB_1 });
    const res = await attach(BOT_B, { external_job_id: JOB_1, replace: true });
    expect(res.status).toBe(201);
    expect(liveAttachments(JOB_1).map((a) => a.bot_id)).toEqual([BOT_B]);
    expect(round(ROUND_J1_UNTIED)).toMatchObject({ r1_bot_id: BOT_B, r1_bot_tie_source: 'job' });
    expect(round(ROUND_J1_SEND_TIED)).toMatchObject({ r1_bot_id: BOT_C, r1_bot_tie_source: 'send' });
    expect(round(ROUND_J1_PINNED)).toMatchObject({ r1_bot_id: BOT_B, r1_bot_version_id: 'c0000000-0000-4000-8000-00000000000b' });
    expect((botsDb.rpcCalls.filter((c) => c.fn === 'r1_bot_attach_job').at(-1) as { args: Row }).args.p_replace).toBe(true);
  });

  it.each([
    ['a draft bot', BOT_DRAFT, JOB_1, ['bot_not_live']],
    ['an archived bot', BOT_ARCHIVED, JOB_1, ['bot_archived', 'bot_not_live']],
    ['a job with no mapping', BOT_A, JOB_UNMAPPED, ['no_live_mapping']],
    ['a job whose only mapping is archived', BOT_A, 'ashby-job-archived', ['no_live_mapping']],
  ])('refused for %s (409), nothing attached or tied', async (_label, botId, job, codes) => {
    const before = JSON.stringify(botsDb.rows('interview_rounds'));
    const res = await attach(botId, { external_job_id: job });
    expect([404, 409]).toContain(res.status);
    if (res.status === 409) expect(codes).toContain(errorCode(res.body));
    expect(liveAttachments(job)).toEqual([]);
    expect(JSON.stringify(botsDb.rows('interview_rounds'))).toBe(before);
  });

  it('a mapping of the other kind (TA screening) still counts as a live mapping', async () => {
    const res = await attach(BOT_A, { external_job_id: JOB_2 });
    expect(res.status).toBe(201);
    expect(res.body.tied).toBe(1);
    expect(round(ROUND_J2_UNTIED).r1_bot_id).toBe(BOT_A);
  });

  it.each([
    ['no job id', {}],
    ['a job id over 256 characters', { external_job_id: 'j'.repeat(257) }],
    ['a job id that is not a string', { external_job_id: 42 }],
  ])('400 for %s, the database is not asked', async (_label, body) => {
    const res = await attach(BOT_A, body);
    expect(res.status).toBe(400);
    expect(botsDb.rpcCalls.map((c) => c.fn)).not.toContain('r1_bot_attach_job');
  });
});

describe('detach (design 2.6, 1.1 step 8)', () => {
  beforeEach(async () => {
    expect((await attach(BOT_A, { external_job_id: JOB_1 })).status).toBe(201);
  });

  it('keep booked (the default): every tie stays, kept counts them', async () => {
    const res = await detach(BOT_A, JOB_1);
    expect(res.status).toBe(200);
    expect(res.body).toMatchObject({ kept: 2, untied: 0 });
    expect(liveAttachments(JOB_1)).toEqual([]);
    expect(round(ROUND_J1_UNTIED)).toMatchObject({ r1_bot_id: BOT_A, r1_bot_tie_source: 'job' });
    const call = botsDb.rpcCalls.find((c) => c.fn === 'r1_bot_detach_job') as { args: Row };
    expect(call.args.p_keep_booked ?? true).toBe(true);
  });

  it('keep_booked=1 is the same as the default', async () => {
    const res = await detach(BOT_A, JOB_1, '1');
    expect(res.body).toMatchObject({ kept: 2, untied: 0 });
  });

  it('keep_booked=0 ("give them the mock call"): job ties are untied; send ties and pins are not', async () => {
    const res = await detach(BOT_A, JOB_1, '0');
    expect(res.status).toBe(200);
    expect(res.body).toMatchObject({ kept: 0, untied: 2 });
    expect(round(ROUND_J1_UNTIED)).toMatchObject({ r1_bot_id: null, r1_bot_tie_source: null });
    expect(round(ROUND_J1_SEND_TIED)).toMatchObject({ r1_bot_id: BOT_C, r1_bot_tie_source: 'send' });
    expect(round(ROUND_J1_PINNED).r1_bot_id).toBe(BOT_B);
  });

  it('the expected-bot guard: detaching through another bot\'s URL detaches nothing', async () => {
    const res = await detach(BOT_B, JOB_1, '0');
    expect([404, 409]).toContain(res.status);
    if (res.status === 409) expect(errorCode(res.body)).toBe('bot_mismatch');
    expect(liveAttachments(JOB_1).map((a) => a.bot_id)).toEqual([BOT_A]);
    expect(round(ROUND_J1_UNTIED).r1_bot_id).toBe(BOT_A);
    const calls = botsDb.rpcCalls.filter((c) => c.fn === 'r1_bot_detach_job');
    for (const call of calls) expect(call.args.p_expected_bot_id).toBe(BOT_B);
  });

  it('a job with no attachment answers 404 or 409', async () => {
    const res = await detach(BOT_A, JOB_2);
    expect([404, 409]).toContain(res.status);
  });

  it('the booked count is the job\'s tied, unpinned, live rounds', async () => {
    const res = await request(appFor(ADMIN)).get(`/api/r1-bots/jobs/${JOB_1}/booked`).set(AUTH);
    expect(res.status).toBe(200);
    // ROUND_J1_UNTIED and _2 (job ties) and ROUND_J1_SEND_TIED (send tie); not the pinned one.
    expect(res.body.booked).toBe(3);
    expect(botsDb.rpcCalls.find((c) => c.fn === 'r1_bot_booked_count')?.args).toEqual({ p_external_job_id: JOB_1 });
  });

  it('while attached the bot cannot be taken offline or archived', async () => {
    const offline = await request(appFor(ADMIN)).post(`/api/r1-bots/${BOT_A}/status`).set(AUTH).send({ status: 'draft' });
    expect(offline.status).toBe(409);
    expect(errorCode(offline.body)).toBe('attached_to_jobs');
    const archive = await request(appFor(ADMIN)).post(`/api/r1-bots/${BOT_A}/archive`).set(AUTH).send({});
    expect(archive.status).toBe(409);
    expect(errorCode(archive.body)).toBe('attached_to_jobs');
    expect(bot(BOT_A).status).toBe('live');
  });
});

describe('reading the jobs (design 1.1 step 8, 3.2)', () => {
  it('GET /:id/jobs lists the bot\'s jobs with their mapping kind and status (interviewer, own bot)', async () => {
    await attach(BOT_A, { external_job_id: JOB_1 });
    const res = await request(appFor(INT1)).get(`/api/r1-bots/${BOT_A}/jobs`).set(AUTH);
    expect(res.status).toBe(200);
    const text = JSON.stringify(res.body);
    expect(text).toContain(JOB_1);
    expect(text).toContain('r1_interview');
    expect(text).toContain('enabled');
    expect(text).not.toContain(JOB_2);
  });

  it('GET /job-options lists live jobs of both kinds with their current interview, never an archived mapping', async () => {
    await attach(BOT_A, { external_job_id: JOB_1 });
    const res = await request(appFor(ADMIN)).get('/api/r1-bots/job-options').set(AUTH);
    expect(res.status).toBe(200);
    const text = JSON.stringify(res.body);
    expect(text).toContain(JOB_1);
    expect(text).toContain(JOB_2);
    expect(text).toContain(BOT_A);
    expect(text).not.toContain('ashby-job-archived');
  });
});

// No time pressure (rulings R2.3, R2.5): the slot rule compares the published ESTIMATE (the seeded
// script: 490 s = 9 minutes, rounded up) with the public slot and is a WARNING, never a refusal; the
// attach answer counts the job's booked Meet interviews whose Recall bot already exists.
describe('the public booking slot (rulings R2.3: a warning) and booked_before_attach (R2.5)', () => {
  it('a bot whose estimate is longer than the public slot is attached, with the warning and its numbers', async () => {
    publicSlot.minutes = 8;
    const res = await attach(BOT_A, { external_job_id: JOB_1 });
    expect(res.status).toBe(201);
    expect(res.body).toMatchObject({ tied: 2, unchanged: false, replaced_bot_id: null });
    expect(res.body.warnings).toEqual([{ path: 'script', code: 'public_slot_too_short', estimate_minutes: 9, slot_minutes: 8 }]);
    expect(botsDb.rpcCalls.map((c) => c.fn)).toContain('r1_bot_attach_job');
    expect(liveAttachments(JOB_1).map((a) => a.bot_id)).toEqual([BOT_A]);
    expect(errorCode(res.body)).toBeUndefined();
  });

  it('a bot that fits the slot attaches with no warning', async () => {
    publicSlot.minutes = 9;
    const res = await attach(BOT_C, { external_job_id: JOB_1 });
    expect(res.status).toBe(201);
    expect(res.body.warnings).toEqual([]);
  });

  it('with public booking off the slot does not matter', async () => {
    const res = await attach(BOT_A, { external_job_id: JOB_1 });
    expect(res.status).toBe(201);
    expect(res.body.warnings).toEqual([]);
  });

  it('an attached bot whose estimate is longer than the slot still publishes; the warning is in the answer', async () => {
    publicSlot.minutes = 8;
    expect((await attach(BOT_C, { external_job_id: JOB_1 })).status).toBe(201);
    const current = bot(BOT_C);
    const script = current.draft_script as ScriptV1Value;
    const saved = await request(appFor(INT1)).put(`/api/r1-bots/${BOT_C}/draft`).set(AUTH).send({
      revision: current.draft_revision, script, scorecard: syncScorecard(script, current.draft_scorecard as ScorecardV1Value),
      settings: validSettings({ name: 'Short screen', max_minutes: 30 }),
    });
    expect(saved.status).toBe(200);
    expect((saved.body.errors as Row[]).map((e) => e.code)).not.toContain('public_slot_too_short');
    expect((saved.body.warnings as Row[]).map((e) => e.code)).toContain('public_slot_too_short');
    const versionsBefore = botsDb.rows('r1_bot_versions').filter((v) => v.bot_id === BOT_C).length;
    const res = await request(appFor(INT1)).post(`/api/r1-bots/${BOT_C}/publish`).set(AUTH).send({ revision: bot(BOT_C).draft_revision, go_live: false });
    expect(res.status).toBe(200);
    expect((res.body.warnings as Row[]).map((e) => e.code)).toContain('public_slot_too_short');
    // The publish is no longer refused, and its content differs from version 1 (seeded with
    // max_minutes 20; the save stored the retired 30), so it creates exactly one version.
    expect(botsDb.rows('r1_bot_versions').filter((v) => v.bot_id === BOT_C)).toHaveLength(versionsBefore + 1);
  });

  it('booked_before_attach counts the job\'s booked Meet interviews whose Recall bot already exists; 0 when unchanged', async () => {
    const booking = (roundId: string) => botsDb.rows('r1_meet_bookings').find((b) => b.round_id === roundId) as Row;
    for (const id of [ROUND_J1_UNTIED, ROUND_J1_UNTIED_2, ROUND_J2_UNTIED]) round(id).channel = 'meet';
    Object.assign(booking(ROUND_J1_UNTIED), { status: 'bot_scheduled', recall_bot_id: 'recall-bot-1', end_at: '2099-01-01T01:00:00.000Z' });
    // Job 1 but no bot yet (it will be created with the longer timer): not counted.
    Object.assign(booking(ROUND_J1_UNTIED_2), { status: 'pending', recall_bot_id: null, end_at: '2099-01-01T01:00:00.000Z' });
    // Another job's booking with a bot: not counted.
    Object.assign(booking(ROUND_J2_UNTIED), { status: 'bot_scheduled', recall_bot_id: 'recall-bot-2', end_at: '2099-01-01T01:00:00.000Z' });
    const res = await attach(BOT_A, { external_job_id: JOB_1 });
    expect(res.status).toBe(201);
    expect(res.body.booked_before_attach).toBe(1);
    const again = await attach(BOT_A, { external_job_id: JOB_1 });
    expect(again.body).toMatchObject({ unchanged: true, booked_before_attach: 0, warnings: [] });
  });
});
