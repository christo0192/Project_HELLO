/**
 * Structured Lexy bots, slice S4: publish, go live, history, copy an old version, discard, take
 * offline, archive and duplicate (design v3 sections 1.1 steps 7, 9, 10; 2.2; 2.5; 2.6; 3.2;
 * acceptance 9.1 S4 "publish errors and warnings").
 *
 * The publish itself is r1_bot_publish (0233): the API passes the draft revision, the content and
 * scorecard sha computed by lib/r1/structured/canonical.ts, the spoken settings and go_live. The
 * fake database answers exactly as the function does, so a wrong sha or spoken object shows up.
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
import type { ScriptV1Value } from '../lib/r1/structured/script.js';
import { syncScorecard, type ScorecardV1Value } from '../lib/r1/structured/scorecard.js';
import { contentSha, scorecardSha } from '../lib/r1/structured/canonical.js';
import { botsDb, type Row } from './support/r1-bots-fake-db.js';
import {
  ADMIN, AUTH, BOT_A, BOT_B, INT1, INT2, JOB_1, JWT, seedAttachment, seedBot, seedMapping, seedRound, spokenOf, validScorecard,
  validScript, validSettings, type BotSettings,
} from './support/r1-bots-fixtures.js';

// ═════════════════════════════════════════════════════════════════════════════════════════════
//  ASSUMED NAMES AND SHAPES (the design does not fix these; align with the builder here, once)
//
//  P1. POST /:id/publish {revision, go_live} answers 200 {version, status} (version = the number,
//      status = the bot's status after it).
//  P2. A refused publish answers 409 with its code (draft_invalid, revision_conflict,
//      structured_off); draft_invalid carries `errors` [{path, code}].
//  P3. GET /:id/history answers {versions:[{version, ...}], events:[...]} (events from
//      audit_events of this bot).
//  P4. "Copy into draft" has no route of its own in design 3.2: the web reads the version and saves
//      it as the draft (PUT draft); publishing that makes a new version number with the old sha.
//  P5. POST /:id/discard {revision} resets the draft script, scorecard and spoken settings to the
//      latest version and moves the revision on, so an open editor's next save is a conflict.
//  P6. POST /:id/status {status:'draft'} and POST /:id/archive answer 409 attached_to_jobs while
//      the bot is attached to a job.
//  P7. POST /:id/duplicate answers 201 with the copy; names "Copy of X", "Copy of X (2)", ... and
//      never over 80 characters.
//  P8. Error answers carry their code as `error` or `error.code` (`errorCode`).
// ═════════════════════════════════════════════════════════════════════════════════════════════

function errorCode(body: any): string | undefined {
  if (typeof body?.error === 'string') return body.error;
  if (typeof body?.error?.code === 'string') return body.error.code;
  if (typeof body?.code === 'string') return body.code;
  return undefined;
}
function versionsOf(body: any): Row[] { return (body?.versions ?? []) as Row[]; }
function eventsOf(body: any): Row[] { return (body?.events ?? []) as Row[]; }

function appFor(user: AuthUser) {
  return createApp({
    nodeEnv: 'test', webOrigin: 'http://localhost:5173',
    authDeps: { getUser: mockAuthGetUser(user, JWT) }, auditSinkOverride: async () => {},
  });
}
function bot(id: string): Row { return botsDb.rows('r1_bots').find((b) => b.id === id) as Row; }
function versions(id: string): Row[] { return botsDb.rows('r1_bot_versions').filter((v) => v.bot_id === id).sort((a, b) => a.version - b.version); }

async function publish(user: AuthUser, id: string, goLive: boolean, revision = bot(id).draft_revision as number) {
  return request(appFor(user)).post(`/api/r1-bots/${id}/publish`).set(AUTH).send({ revision, go_live: goLive });
}
async function save(user: AuthUser, id: string, script: ScriptV1Value, settings: Partial<BotSettings> = {}, scorecard?: ScorecardV1Value) {
  const current = bot(id);
  return request(appFor(user)).put(`/api/r1-bots/${id}/draft`).set(AUTH).send({
    revision: current.draft_revision, script, scorecard: scorecard ?? syncScorecard(script, current.draft_scorecard as ScorecardV1Value),
    settings: validSettings({ name: current.name, role_name: current.role_name, max_minutes: current.max_minutes, job_description: current.job_description, candidate_facts: current.candidate_facts, ...settings }),
  });
}

beforeEach(() => {
  const tables: Record<string, Row[]> = { audit_events: [] };
  seedBot(tables, { id: BOT_A, owner: INT1.id, name: 'Applied AI screen', status: 'draft', revision: 2 });
  seedBot(tables, { id: BOT_B, owner: INT2.id, name: 'Data screen', status: 'live' });
  seedMapping(tables, JOB_1);
  botsDb.reset(tables);
  setRateLimitStore(new MemoryRateLimitStore());
  vi.stubEnv('R1_ENABLED', 'true');
  vi.stubEnv('R1_STRUCTURED_BUILDER', 'on');
  vi.stubEnv('R1_STRUCTURED_INTERVIEWS', 'on');
  vi.stubEnv('RATE_LIMIT_IP', '100000');
  vi.stubEnv('RATE_LIMIT_DEFAULT', '100000');
});

afterEach(() => {
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
});

describe('publish and go live (design 2.5, 3.2)', () => {
  it('go live: version 1 holds exactly the draft, the sha the S2 canonical form gives, and the bot is live', async () => {
    const res = await publish(INT1, BOT_A, true);
    expect(res.status).toBe(200);
    expect(res.body).toMatchObject({ version: 1, status: 'live' });
    const [v1] = versions(BOT_A);
    const b = bot(BOT_A);
    expect(v1).toBeDefined();
    expect(v1!.script).toEqual(b.draft_script);
    expect(v1!.scorecard).toEqual(b.draft_scorecard);
    expect(v1!.spoken).toEqual(spokenOf(b));
    expect(v1!.content_sha).toBe(contentSha({ script: b.draft_script, scorecard: b.draft_scorecard, spoken: spokenOf(b) }));
    expect(v1!.scorecard_sha).toBe(scorecardSha(b.draft_scorecard));
    expect(b).toMatchObject({ status: 'live', latest_version_id: v1!.id });
    const call = botsDb.rpcCalls.find((c) => c.fn === 'r1_bot_publish') as { args: Row };
    expect(call.args).toMatchObject({ p_bot_id: BOT_A, p_expected_revision: 2, p_go_live: true, p_actor: INT1.id });
    expect(botsDb.violations).toEqual([]);
  });

  it('publish without going live keeps a draft bot a draft', async () => {
    const res = await publish(INT1, BOT_A, false);
    expect(res.status).toBe(200);
    expect(res.body).toMatchObject({ version: 1, status: 'draft' });
    expect(bot(BOT_A).status).toBe('draft');
  });

  it('an identical publish makes no new version (same number back), and going live on it adds none either', async () => {
    expect((await publish(INT1, BOT_A, false)).body.version).toBe(1);
    const again = await publish(INT1, BOT_A, false);
    expect(again.status).toBe(200);
    expect(again.body.version).toBe(1);
    const live = await publish(INT1, BOT_A, true);
    expect(live.body).toMatchObject({ version: 1, status: 'live' });
    expect(versions(BOT_A)).toHaveLength(1);
  });

  it('a changed draft makes version 2; a changed setting alone also does (spoken settings are in the version)', async () => {
    await publish(INT1, BOT_A, true);
    const script = validScript();
    script.intro.intro_text = "I'll be talking with you about the Applied AI Engineer role and your recent work.";
    expect((await save(INT1, BOT_A, script)).status).toBe(200);
    expect((await publish(INT1, BOT_A, false)).body).toMatchObject({ version: 2, status: 'live' });
    expect((await save(INT1, BOT_A, script, { candidate_facts: 'The team sits in Bengaluru.' })).status).toBe(200);
    expect((await publish(INT1, BOT_A, false)).body.version).toBe(3);
    expect(versions(BOT_A).map((v) => v.version)).toEqual([1, 2, 3]);
    expect(versions(BOT_A)[2]!.spoken.candidate_facts).toBe('The team sits in Bengaluru.');
  });

  it('copy an old version into the draft and publish: a NEW version number with the old sha (M7)', async () => {
    await publish(INT1, BOT_A, true);
    const [v1] = versions(BOT_A);
    const changed = validScript();
    changed.core.sections[0]!.title = 'Recent work';
    await save(INT1, BOT_A, changed);
    await publish(INT1, BOT_A, false);
    // Copy into draft: version 1's script, scorecard and spoken settings saved as the draft.
    const copy = await save(INT1, BOT_A, v1!.script, { ...v1!.spoken }, v1!.scorecard);
    expect(copy.status).toBe(200);
    const res = await publish(INT1, BOT_A, false);
    expect(res.status).toBe(200);
    expect(res.body.version).toBe(3);
    const all = versions(BOT_A);
    expect(all).toHaveLength(3);
    expect(all[2]!.content_sha).toBe(v1!.content_sha);
    expect(all[2]!.script).toEqual(v1!.script);
  });

  it('a stale revision is 409 revision_conflict and publishes nothing', async () => {
    const res = await publish(INT1, BOT_A, true, 1);
    expect(res.status).toBe(409);
    expect(errorCode(res.body)).toBe('revision_conflict');
    expect(versions(BOT_A)).toHaveLength(0);
    expect(bot(BOT_A).status).toBe('draft');
  });

  it('a draft that breaks the publish rules is 409 draft_invalid with its errors; nothing is published', async () => {
    const script = validScript();
    script.intro.intro_text = 'Hi.';
    script.core.sections[0]!.topics[0]!.requirements = 'short';
    expect((await save(INT1, BOT_A, script)).status).toBe(200);
    const res = await publish(INT1, BOT_A, true);
    expect(res.status).toBe(409);
    expect(errorCode(res.body)).toBe('draft_invalid');
    const codes = (res.body.errors as Row[]).map((e) => e.code);
    expect(codes).toEqual(expect.arrayContaining(['intro_text_required', 'requirements_required']));
    expect(versions(BOT_A)).toHaveLength(0);
    expect(bot(BOT_A).status).toBe('draft');
  });

  it('warnings never block: a draft whose only issues are warnings goes live', async () => {
    const script = validScript();
    script.qualifications.topics = [{
      id: 't_qual000001', kind: 'criteria', title: 'Notice period', requirements: '', pass_rule: '',
      question: { mode: 'typed', text: 'What notice period are you serving at the moment?', from_sha: null },
      personalise: false, depth: 'minimal', levels: null,
    }];
    const saved = await save(INT1, BOT_A, script, { job_description: 'The salary is 12 LPA. You may work with several teams.' });
    expect((saved.body.warnings as Row[]).map((w) => w.code)).toEqual(expect.arrayContaining(['check_cannot_fail', 'jd_lines_dropped']));
    const res = await publish(INT1, BOT_A, true);
    expect(res.status).toBe(200);
    expect(res.body.status).toBe('live');
  });

  it('the publish is checked again at publish time: a stored draft_valid of true does not let a broken draft through', async () => {
    const broken = structuredClone(bot(BOT_A).draft_script) as ScriptV1Value;
    broken.core.sections = [];
    Object.assign(bot(BOT_A), { draft_script: broken, draft_scorecard: syncScorecard(broken, validScorecard()), draft_valid: true });
    const res = await publish(INT1, BOT_A, true);
    expect(res.status).toBe(409);
    expect(errorCode(res.body)).toBe('draft_invalid');
    expect(versions(BOT_A)).toHaveLength(0);
  });

  it('an archived bot cannot be published', async () => {
    seedBot(botsDb.tables, { id: 'b0000000-0000-4000-8000-0000000000aa', owner: INT1.id, name: 'Archived one', status: 'archived' });
    const res = await publish(INT1, 'b0000000-0000-4000-8000-0000000000aa', true);
    expect([404, 409]).toContain(res.status);
    expect(bot('b0000000-0000-4000-8000-0000000000aa').status).toBe('archived');
  });
});

describe('history (design 1.1 step 9)', () => {
  it('lists every version and the audit events of the bot, and nothing of another bot', async () => {
    await publish(INT1, BOT_A, true);
    const script = validScript();
    script.core.sections[0]!.title = 'Recent work';
    await save(INT1, BOT_A, script);
    await publish(INT1, BOT_A, false);
    await publish(INT2, BOT_B, false); // another bot's event
    const res = await request(appFor(INT1)).get(`/api/r1-bots/${BOT_A}/history`).set(AUTH);
    expect(res.status).toBe(200);
    expect(versionsOf(res.body).map((v) => v.version).sort()).toEqual([1, 2]);
    expect(eventsOf(res.body).length).toBeGreaterThanOrEqual(2);
    expect(JSON.stringify(eventsOf(res.body))).toContain('publish');
    expect(JSON.stringify(res.body)).not.toContain(BOT_B);
  });

  it('a viewer reads the history of any bot', async () => {
    await publish(INT1, BOT_A, true);
    const viewer: AuthUser = { ...ADMIN, id: 'a0000000-0000-4000-8000-0000000000ff', appRole: 'viewer' };
    const res = await request(appFor(viewer)).get(`/api/r1-bots/${BOT_A}/history`).set(AUTH);
    expect(res.status).toBe(200);
    expect(versionsOf(res.body)).toHaveLength(1);
  });
});

describe('discard (design 3.2)', () => {
  it('resets the draft to the latest version and moves the revision on', async () => {
    await publish(INT1, BOT_A, true);
    const [v1] = versions(BOT_A);
    const changed = validScript();
    changed.core.sections[0]!.title = 'Not yet published';
    await save(INT1, BOT_A, changed, { role_name: 'Someone else', candidate_facts: 'Unpublished fact.' });
    const revision = bot(BOT_A).draft_revision as number;
    const res = await request(appFor(INT1)).post(`/api/r1-bots/${BOT_A}/discard`).set(AUTH).send({ revision });
    expect(res.status).toBe(200);
    const b = bot(BOT_A);
    expect(b.draft_script).toEqual(v1!.script);
    expect(b.draft_scorecard).toEqual(v1!.scorecard);
    expect(spokenOf(b)).toEqual(v1!.spoken);
    expect(b.draft_revision).toBeGreaterThan(revision);
    expect(b.status).toBe('live');
    expect(botsDb.violations).toEqual([]);
  });

  it('a stale revision is 409 revision_conflict and keeps the draft', async () => {
    await publish(INT1, BOT_A, true);
    const changed = validScript();
    changed.core.sections[0]!.title = 'Keep me';
    await save(INT1, BOT_A, changed);
    const res = await request(appFor(INT1)).post(`/api/r1-bots/${BOT_A}/discard`).set(AUTH).send({ revision: 1 });
    expect(res.status).toBe(409);
    expect(errorCode(res.body)).toBe('revision_conflict');
    expect((bot(BOT_A).draft_script as ScriptV1Value).core.sections[0]!.title).toBe('Keep me');
  });
});

describe('take offline and archive (design 1.1 step 10, 2.6)', () => {
  beforeEach(() => {
    seedAttachment(botsDb.tables, BOT_B, JOB_1);
    seedRound(botsDb.tables, 'f0000000-0000-4000-8000-000000000001', null, { r1_bot_id: BOT_B, r1_bot_tie_source: 'send' });
  });

  it('take offline while attached: 409 attached_to_jobs, still live', async () => {
    const res = await request(appFor(INT2)).post(`/api/r1-bots/${BOT_B}/status`).set(AUTH).send({ status: 'draft' });
    expect(res.status).toBe(409);
    expect(errorCode(res.body)).toBe('attached_to_jobs');
    expect(bot(BOT_B).status).toBe('live');
  });

  it('archive while attached: 409 attached_to_jobs, not archived', async () => {
    const res = await request(appFor(INT2)).post(`/api/r1-bots/${BOT_B}/archive`).set(AUTH).send({});
    expect(res.status).toBe(409);
    expect(errorCode(res.body)).toBe('attached_to_jobs');
    expect(bot(BOT_B).archived_at).toBeNull();
  });

  it('once detached it can be taken offline and archived; a round sent with it keeps its bot (m13)', async () => {
    botsDb.rows('r1_bot_job_attachments')[0]!.detached_at = '2026-12-20T00:00:00.000Z';
    botsDb.rows('r1_bot_job_attachments')[0]!.detached_by = ADMIN.id;
    const offline = await request(appFor(INT2)).post(`/api/r1-bots/${BOT_B}/status`).set(AUTH).send({ status: 'draft' });
    expect(offline.status).toBe(200);
    expect(bot(BOT_B).status).toBe('draft');
    const archived = await request(appFor(INT2)).post(`/api/r1-bots/${BOT_B}/archive`).set(AUTH).send({});
    expect(archived.status).toBe(200);
    expect(bot(BOT_B)).toMatchObject({ status: 'archived' });
    expect(botsDb.rows('interview_rounds')[0]).toMatchObject({ r1_bot_id: BOT_B, r1_bot_tie_source: 'send' });
    expect(botsDb.violations).toEqual([]);
  });

  it('only "draft" is a status the route takes (a bot goes live through publish)', async () => {
    const res = await request(appFor(INT1)).post(`/api/r1-bots/${BOT_A}/status`).set(AUTH).send({ status: 'live' });
    expect([400, 409]).toContain(res.status);
    expect(bot(BOT_A).status).toBe('draft');
  });
});

describe('duplicate (design 1.1 step 10, m21)', () => {
  it('"Copy of X", then "Copy of X (2)": drafts with the source\'s draft, no version, revision 1', async () => {
    await publish(INT1, BOT_A, true);
    const first = await request(appFor(INT1)).post(`/api/r1-bots/${BOT_A}/duplicate`).set(AUTH).send({});
    expect(first.status).toBe(201);
    const second = await request(appFor(INT1)).post(`/api/r1-bots/${BOT_A}/duplicate`).set(AUTH).send({});
    expect(second.status).toBe(201);
    const names = botsDb.rows('r1_bots').map((b) => b.name);
    expect(names).toContain('Copy of Applied AI screen');
    expect(names).toContain('Copy of Applied AI screen (2)');
    const copy = botsDb.rows('r1_bots').find((b) => b.name === 'Copy of Applied AI screen') as Row;
    expect(copy).toMatchObject({ status: 'draft', latest_version_id: null, draft_revision: 1, owner_id: INT1.id, archived_at: null });
    expect(copy.draft_script).toEqual(bot(BOT_A).draft_script);
    expect(copy.draft_scorecard).toEqual(bot(BOT_A).draft_scorecard);
    expect(spokenOf(copy)).toEqual(spokenOf(bot(BOT_A)));
    expect(botsDb.rows('r1_bot_versions').filter((v) => v.bot_id === copy.id)).toEqual([]);
    expect(botsDb.violations).toEqual([]);
  });

  it('a long source name still makes a copy of at most 80 characters', async () => {
    const long = 'L'.repeat(78);
    Object.assign(bot(BOT_A), { name: long });
    const res = await request(appFor(INT1)).post(`/api/r1-bots/${BOT_A}/duplicate`).set(AUTH).send({});
    expect(res.status).toBe(201);
    const copy = botsDb.rows('r1_bots').find((b) => b.id !== BOT_A && b.id !== BOT_B) as Row;
    expect(copy.name.trim().length).toBeLessThanOrEqual(80);
    expect(copy.name.trim().length).toBeGreaterThan(0);
  });
});

describe('history reads (design 1.1 step 9)', () => {
  const LABEL = 'Senior Platform Engineer, Bengaluru';

  it('the audit read is bounded below by the bot\'s own creation time', async () => {
    await publish(INT1, BOT_A, true);
    botsDb.queries.length = 0;
    const res = await request(appFor(INT1)).get(`/api/r1-bots/${BOT_A}/history`).set(AUTH);
    expect(res.status).toBe(200);
    const audit = botsDb.queries.filter((q) => q.table === 'audit_events' && q.op === 'select');
    expect(audit.length).toBeGreaterThan(0);
    const created = Date.parse(bot(BOT_A).created_at as string);
    for (const query of audit) {
      const bound = query.filters.find(([op, column]) => (op === 'gte' || op === 'gt') && column === 'created_at');
      expect(bound, `audit read without a created_at lower bound: ${JSON.stringify(query.filters)}`).toBeDefined();
      const at = Date.parse(String(bound![2]));
      expect(at).toBeLessThanOrEqual(created);
      expect(at).toBeGreaterThanOrEqual(created - 24 * 3600_000);
    }
  });

  it('event text names a job by its label, never by its raw Ashby job id', async () => {
    (botsDb.rows('ashby_job_mappings').find((m) => m.external_job_id === JOB_1) as Row).label = LABEL;
    await publish(INT1, BOT_A, true);
    const attached = await request(appFor(ADMIN)).post(`/api/r1-bots/${BOT_A}/jobs`).set(AUTH).send({ external_job_id: JOB_1 });
    expect(attached.status).toBe(201);
    const detached = await request(appFor(ADMIN)).delete(`/api/r1-bots/${BOT_A}/jobs/${JOB_1}?keep_booked=1`).set(AUTH);
    expect(detached.status).toBe(200);
    const res = await request(appFor(INT1)).get(`/api/r1-bots/${BOT_A}/history`).set(AUTH);
    expect(res.status).toBe(200);
    const events = eventsOf(res.body);
    const jobEvents = events.filter((e) => JSON.stringify(e).includes(LABEL));
    expect(jobEvents.length).toBeGreaterThanOrEqual(2); // attach and detach
    for (const event of events) {
      expect(typeof event.text).toBe('string');
      expect(event.text as string, 'event text carries the raw Ashby job id').not.toContain(JOB_1);
    }
    expect(jobEvents.some((e) => String(e.text).includes(LABEL))).toBe(true);
  });
});
