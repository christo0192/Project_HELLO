/**
 * Structured Lexy bots, slice S4: creating a bot and autosaving its draft (design v3 sections 1.1,
 * 2.2, 2.3.1 to 2.3.4, 2.5, 3.2, 7.4; acceptance 9.1 S4 "Autosave conflict; publish errors and
 * warnings").
 *
 *   - create from the starter script and the default scorecard;
 *   - autosave is a conditional update on draft_revision (409 revision_conflict on a stale one);
 *   - only the 0233 granted columns of r1_bots are ever written directly;
 *   - the scorecard is kept in step with the script on every save (syncScorecard);
 *   - draft validity (the publish rules) is stored in draft_valid and answered with its issues;
 *   - every publish error and warning code of 2.3.2 surfaces in the save answer;
 *   - 10 to 30 minutes only (release 1, decisions-3 B1: nothing over 30 may be saved).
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
import {
  ScriptV1, STARTER_CLOSING_QUESTION, STARTER_CLOSING_TITLE, STARTER_SECTION_TITLE, validateForPublish, type ScriptV1Value,
} from '../lib/r1/structured/script.js';
import { defaultScorecard, syncScorecard, type ScorecardV1Value } from '../lib/r1/structured/scorecard.js';
import { estimateScript } from '../lib/r1/structured/estimate.js';
import { botsDb, jsonbText, R1_BOTS_JSONB_CAPS, R1_BOTS_UPDATE_GRANT, type Row } from './support/r1-bots-fake-db.js';
import {
  ADMIN, AUTH, BOT_A, BOT_B, INT1, INT2, JWT, SECTION_1, TOPIC_CORE_1, TOPIC_CORE_2, TOPIC_WRAP, seedBot, topic,
  validScorecard, validScript, validSettings, type BotSettings,
} from './support/r1-bots-fixtures.js';

// ═════════════════════════════════════════════════════════════════════════════════════════════
//  ASSUMED NAMES AND SHAPES (the design does not fix these; align with the builder here, once)
//
//  D1. POST /api/r1-bots answers 201 with the Bot; its id is `id`.
//  D2. PUT /api/r1-bots/:id/draft takes {revision, script, scorecard, settings} with settings
//      {name, role_name, max_minutes, job_description, candidate_facts} and answers 200
//      {revision, valid, errors, warnings, estimate_seconds}; errors and warnings are arrays of
//      {path, code} exactly as validateForPublish reports them.
//  D3. A save that breaks a DRAFT rule (2.3.1: shape, unknown key, duplicate id, over 30 topics)
//      or a length outside 10..30 is refused with 400 (or 422) and writes nothing. A save that only
//      breaks PUBLISH rules is stored with valid:false.
//  D4. Error answers carry their code as `error` or `error.code` (`errorCode`).
//  D5. A taken name (case and spaces ignored, archived bots excepted) answers 409.
//  D7. A save over a column's database cap answers 400 `draft_too_large`; text with U+0000 answers
//      400 `text_ill_formed` (read as the top-level code or a code in `errors`); a save that loses a
//      race with an archive answers 409 `archived`.
//  D6. GET /api/r1-bots/:id answers the Bot: `id`, `name`, `status`, the draft script and scorecard
//      (`draft.script` or `draft_script`), the revision (`revision` or `draft_revision`), the issues
//      (`errors` / `warnings`, top level or under `issues`), the estimate (`estimate_seconds` or
//      `estimate.total_seconds`) and the latest version summary (`latest_version.version`).
// ═════════════════════════════════════════════════════════════════════════════════════════════

const readScript = (b: any) => b?.draft?.script ?? b?.draft_script;
const readRevision = (b: any) => b?.revision ?? b?.draft_revision ?? b?.draft?.revision;
const readErrors = (b: any) => b?.errors ?? b?.issues?.errors;
const readEstimate = (b: any) => b?.estimate_seconds ?? b?.estimate?.total_seconds ?? b?.estimate?.seconds;
const readLatestVersion = (b: any) => b?.latest_version?.version ?? b?.latest_version_number;

function errorCode(body: any): string | undefined {
  if (typeof body?.error === 'string') return body.error;
  if (typeof body?.error?.code === 'string') return body.error.code;
  if (typeof body?.code === 'string') return body.code;
  return undefined;
}

interface DraftBody { revision: number; script: unknown; scorecard: unknown; settings: BotSettings }

function appFor(user: AuthUser) {
  return createApp({
    nodeEnv: 'test', webOrigin: 'http://localhost:5173',
    authDeps: { getUser: mockAuthGetUser(user, JWT) }, auditSinkOverride: async () => {},
  });
}

function bot(id: string): Row { return botsDb.rows('r1_bots').find((b) => b.id === id) as Row; }

async function save(user: AuthUser, id: string, body: Partial<DraftBody> = {}) {
  const current = bot(id);
  const script = (body.script ?? current?.draft_script ?? validScript()) as ScriptV1Value;
  const full: DraftBody = {
    revision: body.revision ?? (current?.draft_revision as number),
    script,
    scorecard: body.scorecard ?? syncScorecard(script, (current?.draft_scorecard ?? validScorecard(script)) as ScorecardV1Value),
    settings: body.settings ?? validSettings({ name: current?.name }),
  };
  return request(appFor(user)).put(`/api/r1-bots/${id}/draft`).set(AUTH).send(full);
}

function issues(list: unknown): string[] { return Array.isArray(list) ? list.map((i: any) => i.code) : []; }

function grantedWritesOnly(): void {
  expect(botsDb.violations).toEqual([]);
  for (const write of botsDb.writes.filter((w) => w.table === 'r1_bots' && w.op === 'update')) {
    for (const key of Object.keys(write.payload as Row)) expect(R1_BOTS_UPDATE_GRANT.has(key), `r1_bots.${key} written directly`).toBe(true);
  }
}

beforeEach(() => {
  const tables: Record<string, Row[]> = { audit_events: [] };
  seedBot(tables, { id: BOT_A, owner: INT1.id, name: 'Applied AI screen', status: 'draft', revision: 4 });
  seedBot(tables, { id: BOT_B, owner: INT2.id, name: 'Data screen', status: 'live' });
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

describe('fixture sanity (not the builder)', () => {
  it('the valid script publishes with no error under the S2 rules', () => {
    const script = validScript();
    const report = validateForPublish({ script, scorecard: validScorecard(script), spoken: { max_minutes: 30, role_name: 'Applied AI Engineer', job_description: '', candidate_facts: '' } });
    expect(report.errors).toEqual([]);
  });
});

describe('create from the starter (design 1.1 step 2, 2.3.4, 6.2.3)', () => {
  it('201: a draft owned by the creator, revision 1, the starter script and its default scorecard, not yet valid', async () => {
    const res = await request(appFor(INT1)).post('/api/r1-bots').set(AUTH).send({ name: 'Sales screen', bot_type: 'structured' });
    expect(res.status).toBe(201);
    const row = botsDb.rows('r1_bots').find((b) => b.name === 'Sales screen') as Row;
    expect(row).toBeDefined();
    expect(res.body.id).toBe(row.id);
    expect(row).toMatchObject({ owner_id: INT1.id, status: 'draft', bot_type: 'structured', draft_revision: 1, latest_version_id: null, max_minutes: 30 });
    const script = ScriptV1.parse(row.draft_script);
    expect(script.intro.small_talk).toBe(true);
    expect(script.intro.topics).toEqual([]);
    expect(script.intro.intro_text.length).toBeGreaterThanOrEqual(20);
    expect(script.qualifications.topics).toEqual([]);
    expect(script.core.sections).toHaveLength(1);
    expect(script.core.sections[0]!.title).toBe(STARTER_SECTION_TITLE);
    expect(script.core.sections[0]!.topics).toHaveLength(1);
    expect(script.core.sections[0]!.topics[0]).toMatchObject({ kind: 'competency', depth: 'minimal' });
    expect(script.wrapup.topics).toHaveLength(1);
    expect(script.wrapup.topics[0]).toMatchObject({ kind: 'open_ended', title: STARTER_CLOSING_TITLE, question: { text: STARTER_CLOSING_QUESTION } });
    expect(script.wrapup.answer_candidate_questions).toBe(true);
    expect(script.wrapup.closing_note).toBe('');
    expect(row.draft_scorecard).toEqual(defaultScorecard(script));
    // The starter has an empty topic title and no role name: it cannot go live yet.
    expect(row.draft_valid).toBe(false);
    grantedWritesOnly();
  });

  it.each([
    ['another bot type', { name: 'X bot', bot_type: 'roleplay' }],
    ['no name', { bot_type: 'structured' }],
    ['a blank name', { name: '   ', bot_type: 'structured' }],
    ['a name over 80 characters', { name: 'n'.repeat(81), bot_type: 'structured' }],
  ])('400 for %s, nothing written', async (_label, body) => {
    const before = botsDb.rows('r1_bots').length;
    const res = await request(appFor(INT1)).post('/api/r1-bots').set(AUTH).send(body);
    expect(res.status).toBe(400);
    expect(botsDb.rows('r1_bots')).toHaveLength(before);
  });

  it('a taken name (other case and spaces) answers 409 and writes nothing (D5)', async () => {
    const res = await request(appFor(INT1)).post('/api/r1-bots').set(AUTH).send({ name: '  applied ai SCREEN ', bot_type: 'structured' });
    expect(res.status).toBe(409);
    expect(botsDb.rows('r1_bots')).toHaveLength(2);
  });
});

describe('reading one bot (design 3.2)', () => {
  it('answers the draft, revision, issues, estimate and the latest version summary', async () => {
    const res = await request(appFor(INT2)).get(`/api/r1-bots/${BOT_B}`).set(AUTH);
    expect(res.status).toBe(200);
    const stored = bot(BOT_B);
    expect(res.body).toMatchObject({ id: BOT_B, name: 'Data screen', status: 'live' });
    expect(readScript(res.body)).toEqual(stored.draft_script);
    expect(readRevision(res.body)).toBe(stored.draft_revision);
    expect(readErrors(res.body)).toEqual([]);
    expect(readEstimate(res.body)).toBe(estimateScript(stored.draft_script as ScriptV1Value).total_seconds);
    expect(readLatestVersion(res.body)).toBe(1);
  });

  it('a draft bot that never went live has no latest version', async () => {
    const res = await request(appFor(INT1)).get(`/api/r1-bots/${BOT_A}`).set(AUTH);
    expect(res.status).toBe(200);
    expect(readLatestVersion(res.body) ?? null).toBeNull();
  });

  it('an unknown or malformed id is 404 or 400', async () => {
    expect((await request(appFor(ADMIN)).get('/api/r1-bots/b0000000-0000-4000-8000-0000000000ff').set(AUTH)).status).toBe(404);
    expect([400, 404]).toContain((await request(appFor(ADMIN)).get('/api/r1-bots/not-a-uuid').set(AUTH)).status);
  });
});

describe('autosave with the revision check (design 2.5, 7.4)', () => {
  it('200: stores the draft, moves the revision on by one and answers the issues and the estimate', async () => {
    const script = validScript();
    const res = await save(INT1, BOT_A, { revision: 4, script });
    expect(res.status).toBe(200);
    expect(res.body.revision).toBe(5);
    expect(bot(BOT_A).draft_revision).toBe(5);
    expect(bot(BOT_A).draft_script).toEqual(script);
    expect(res.body.valid).toBe(true);
    expect(res.body.errors).toEqual([]);
    expect(Array.isArray(res.body.warnings)).toBe(true);
    expect(res.body.estimate_seconds).toBe(estimateScript(script).total_seconds);
    grantedWritesOnly();
  });

  it('409 revision_conflict on a stale revision; the stored draft is untouched', async () => {
    const before = JSON.stringify(bot(BOT_A));
    const script = validScript();
    script.intro.intro_text = 'A different introduction that the other tab wrote for this role.';
    const res = await save(INT1, BOT_A, { revision: 3, script });
    expect(res.status).toBe(409);
    expect(errorCode(res.body)).toBe('revision_conflict');
    expect(JSON.stringify(bot(BOT_A))).toBe(before);
  });

  it('two saves of the same revision: the second is a conflict (single flight, no lost update)', async () => {
    const first = await save(INT1, BOT_A, { revision: 4 });
    expect(first.status).toBe(200);
    const script = validScript();
    script.intro.intro_text = 'Written in a second tab that never saw the first save of this draft.';
    const second = await save(INT1, BOT_A, { revision: 4, script });
    expect(second.status).toBe(409);
    expect(errorCode(second.body)).toBe('revision_conflict');
    expect((bot(BOT_A).draft_script as ScriptV1Value).intro.intro_text).not.toBe(script.intro.intro_text);
  });

  it.each([
    ['an unknown key in the script', (s: Row) => { s.extra = true; }],
    ['a topic id that breaks the id rule', (s: Row) => { s.core.sections[0].topics[0].id = 'topic-1'; }],
    ['a duplicate topic id', (s: Row) => { s.core.sections[0].topics.push({ ...s.core.sections[0].topics[0] }); }],
    ['31 topics', (s: Row) => {
      s.core.sections = Array.from({ length: 4 }, (_, i) => ({
        id: `s_sect00000${i + 2}`, title: `S${i}`, goal: '',
        topics: Array.from({ length: 8 }, (_, j) => topic({ id: `t_x${i}${j}0000000`.slice(0, 12) })),
      }));
    }],
  ])('a draft-rule failure (%s) is refused (400) and writes nothing (D3)', async (_label, mutate) => {
    const script = structuredClone(validScript()) as Row;
    mutate(script);
    const before = JSON.stringify(bot(BOT_A));
    const res = await save(INT1, BOT_A, { revision: 4, script, scorecard: validScorecard() });
    expect([400, 422]).toContain(res.status);
    expect(JSON.stringify(bot(BOT_A))).toBe(before);
  });

  it('settings are stored in their own columns', async () => {
    const settings = validSettings({ name: 'Renamed screen', role_name: 'ML Engineer', max_minutes: 20, job_description: 'You may work with several teams.', candidate_facts: 'The team is in Bengaluru.' });
    const res = await save(INT1, BOT_A, { revision: 4, settings });
    expect(res.status).toBe(200);
    // max_minutes is retired (no time pressure, rulings R2.1): the 20 sent is ignored, 30 is stored.
    expect(bot(BOT_A)).toMatchObject({
      name: 'Renamed screen', role_name: 'ML Engineer', max_minutes: 30, job_description: 'You may work with several teams.',
      candidate_facts: 'The team is in Bengaluru.', updated_by: INT1.id,
    });
    grantedWritesOnly();
  });

  it.each([1, 10, 25, 30, 45, 60])('%i minutes is accepted and ignored: the stored column is 30 (retired)', async (minutes) => {
    const res = await save(INT1, BOT_A, { revision: 4, settings: validSettings({ name: 'Applied AI screen', max_minutes: minutes }) });
    expect(res.status).toBe(200);
    expect(bot(BOT_A).max_minutes).toBe(30);
  });

  it('settings without max_minutes are saved, and 30 is stored', async () => {
    const { max_minutes: _dropped, ...settings } = validSettings({ name: 'Applied AI screen' });
    const res = await save(INT1, BOT_A, { revision: 4, settings: settings as never });
    expect(res.status).toBe(200);
    expect(bot(BOT_A).max_minutes).toBe(30);
  });

  it.each([0, 61, 20.5, '30'])('%s minutes is refused (an integer 1 to 60 when sent) and nothing is written', async (minutes) => {
    const before = JSON.stringify(bot(BOT_A));
    const res = await save(INT1, BOT_A, { revision: 4, settings: validSettings({ name: 'Applied AI screen', max_minutes: minutes as number }) });
    expect([400, 422]).toContain(res.status);
    expect(JSON.stringify(bot(BOT_A))).toBe(before);
  });

  it('only the granted columns are ever written: a body naming status, owner or the latest version changes none of them', async () => {
    const script = validScript();
    const res = await request(appFor(INT1)).put(`/api/r1-bots/${BOT_A}/draft`).set(AUTH).send({
      revision: 4, script, scorecard: validScorecard(script), settings: validSettings({ name: 'Applied AI screen' }),
      status: 'live', owner_id: INT2.id, latest_version_id: 'c0000000-0000-4000-8000-00000000000b', draft_valid: true,
    });
    expect([200, 400]).toContain(res.status);
    expect(bot(BOT_A)).toMatchObject({ status: 'draft', owner_id: INT1.id, latest_version_id: null });
    grantedWritesOnly();
  });

  it('an admin may save another interviewer\'s bot; the owner does not change', async () => {
    const res = await save(ADMIN, BOT_A, { revision: 4 });
    expect(res.status).toBe(200);
    expect(bot(BOT_A).owner_id).toBe(INT1.id);
    expect(bot(BOT_A).updated_by).toBe(ADMIN.id);
  });
});

describe('the scorecard is kept in step with the script (design 2.3.1)', () => {
  it('a new rateable topic is added as rated and equal weights are recomputed', async () => {
    const script = validScript();
    script.core.sections[0]!.topics.push(topic({ id: TOPIC_CORE_2, title: 'Testing', requirements: 'Writes tests that catch real failures early.' }));
    const stale = validScorecard(validScript()); // knows only TOPIC_CORE_1
    const res = await save(INT1, BOT_A, { revision: 4, script, scorecard: stale });
    expect(res.status).toBe(200);
    const stored = bot(BOT_A).draft_scorecard as ScorecardV1Value;
    expect(stored).toEqual(syncScorecard(script, stale));
    expect(stored.items.map((i) => [i.topic_id, i.rated, i.weight_bps])).toEqual([[TOPIC_CORE_1, true, 5000], [TOPIC_CORE_2, true, 5000]]);
  });

  it('a deleted topic is dropped from the scorecard, not refused', async () => {
    const two = validScript();
    two.core.sections[0]!.topics.push(topic({ id: TOPIC_CORE_2, title: 'Testing', requirements: 'Writes tests that catch real failures early.' }));
    const scorecardForTwo = defaultScorecard(two);
    const res = await save(INT1, BOT_A, { revision: 4, script: validScript(), scorecard: scorecardForTwo });
    expect(res.status).toBe(200);
    const stored = bot(BOT_A).draft_scorecard as ScorecardV1Value;
    expect(stored.items.map((i) => i.topic_id)).toEqual([TOPIC_CORE_1]);
    expect(stored).toEqual(syncScorecard(validScript(), scorecardForTwo));
  });

  it('custom weights are kept as typed (nothing is redistributed on save)', async () => {
    const script = validScript();
    script.core.sections[0]!.topics.push(topic({ id: TOPIC_CORE_2, title: 'Testing', requirements: 'Writes tests that catch real failures early.' }));
    const custom: ScorecardV1Value = { ...defaultScorecard(script), weights_mode: 'custom' };
    custom.items = custom.items.map((i, n) => ({ ...i, weight_bps: n === 0 ? 7000 : 3000 }));
    const res = await save(INT1, BOT_A, { revision: 4, script, scorecard: custom });
    expect(res.status).toBe(200);
    expect((bot(BOT_A).draft_scorecard as ScorecardV1Value).items.map((i) => i.weight_bps)).toEqual([7000, 3000]);
  });
});

// ─────────────────────────────────────────────────────────────────────────────────────────────
// Draft validity and every publish error / warning of 2.3.2 in the save answer. Each mutation is
// first checked against the S2 validator itself, so a fixture slip shows as a fixture failure.
// ─────────────────────────────────────────────────────────────────────────────────────────────

interface Case { code: string; kind: 'error' | 'warning'; script?: (s: ScriptV1Value) => void; scorecard?: (c: ScorecardV1Value, s: ScriptV1Value) => ScorecardV1Value; settings?: Partial<BotSettings> }

const qualification = (over: Partial<ReturnType<typeof topic>> = {}) => topic({
  id: 't_qual000001', kind: 'criteria', title: 'Notice period', requirements: '', pass_rule: 'Can join within 60 days',
  depth: 'minimal', question: { mode: 'typed', text: 'What notice period are you serving at the moment?', from_sha: null }, ...over,
});

const CASES: Case[] = [
  { code: 'role_name_required', kind: 'error', settings: { role_name: '' } },
  { code: 'intro_text_required', kind: 'error', script: (s) => { s.intro.intro_text = 'Hello there.'; } },
  { code: 'core_empty', kind: 'error', script: (s) => { s.core.sections = []; } },
  { code: 'section_empty', kind: 'error', script: (s) => { s.core.sections[0]!.topics = []; } },
  { code: 'section_title_required', kind: 'error', script: (s) => { s.core.sections[0]!.title = ''; } },
  { code: 'title_required', kind: 'error', script: (s) => { s.core.sections[0]!.topics[0]!.title = ''; } },
  { code: 'question_required', kind: 'error', script: (s) => { s.core.sections[0]!.topics[0]!.question.text = ''; } },
  { code: 'text_unsafe', kind: 'error', script: (s) => { s.intro.intro_text = 'Please read https://example.com/role before we talk about this role today.'; } },
  { code: 'requirements_required', kind: 'error', script: (s) => { s.core.sections[0]!.topics[0]!.requirements = 'short'; } },
  { code: 'intro_kind', kind: 'error', script: (s) => { s.intro.topics = [topic({ id: 't_warm000001' })]; } },
  { code: 'wrapup_kind', kind: 'error', script: (s) => { s.wrapup.topics[0]!.kind = 'competency'; } },
  { code: 'qualification_kind', kind: 'error', script: (s) => { s.qualifications.topics = [qualification({ kind: 'competency' })]; } },
  { code: 'qualification_depth', kind: 'error', script: (s) => { s.qualifications.topics = [qualification({ depth: 'deep_dive' })]; } },
  { code: 'pass_rule_misplaced', kind: 'error', script: (s) => { s.core.sections[0]!.topics[0]!.pass_rule = 'Has five years'; } },
  { code: 'question_not_generated', kind: 'error', script: (s) => { s.core.sections[0]!.topics[0]!.question = { mode: 'generated', text: '', from_sha: null }; } },
  {
    code: 'scorecard_weights_total', kind: 'error',
    script: (s) => { s.core.sections[0]!.topics.push(topic({ id: TOPIC_CORE_2, title: 'Testing', requirements: 'Writes tests that catch real failures early.' })); },
    scorecard: (_c, s) => { const c = { ...defaultScorecard(s), weights_mode: 'custom' as const }; c.items = c.items.map((i) => ({ ...i, weight_bps: 3000 })); return c; },
  },
  { code: 'scorecard_thresholds', kind: 'error', scorecard: (c) => ({ ...c, borderline_min: 63 }) },
  { code: 'scorecard_nothing_rated', kind: 'error', scorecard: (c) => ({ ...c, items: c.items.map((i) => ({ ...i, rated: false, weight_bps: 0 })) }) },
  { code: 'check_cannot_fail', kind: 'warning', script: (s) => { s.qualifications.topics = [qualification({ pass_rule: '' })]; } },
  { code: 'question_stale', kind: 'warning', script: (s) => { s.core.sections[0]!.topics[0]!.question = { mode: 'generated', text: 'How did you keep that service reliable when traffic grew?', from_sha: 'f'.repeat(64) }; } },
  {
    code: 'levels_stale', kind: 'warning',
    script: (s) => { s.core.sections[0]!.topics[0]!.levels = { strong_no: 'a', no: 'b', mixed: 'c', yes: 'd', strong_yes: 'e', from_sha: '0'.repeat(64) }; },
  },
  // No time pressure (rulings R2.3): no bot maximum (estimate_over_limit is gone); an estimate over the
  // 60-minute safety stop warns: 9 deep dives = 3780 s of topics alone.
  {
    code: 'estimate_over_safety_stop', kind: 'warning', settings: { max_minutes: 10 },
    script: (s) => {
      s.core.sections[0]!.topics = Array.from({ length: 8 }, (_, i) => topic({ id: `t_deep00000${i}`, title: `Deep ${i}`, depth: 'deep_dive' }));
      s.core.sections.push({ id: 's_second0000', title: 'Second', goal: '', topics: [topic({ id: 't_deep000009', title: 'Deep 9', depth: 'deep_dive' })] });
    },
  },
  {
    code: 'no_select_possible', kind: 'warning',
    script: (s) => { s.core.sections[0]!.topics = [topic({ id: TOPIC_CORE_1, kind: 'criteria', title: 'Works on site', requirements: 'Can work from the Bengaluru office.', depth: 'minimal' })]; },
    scorecard: (_c, s) => { const c = defaultScorecard(s); c.criteria = c.criteria.map((e) => ({ ...e, rated: true })); return syncScorecard(s, c); },
  },
  { code: 'jd_lines_dropped', kind: 'warning', settings: { job_description: 'The salary is 12 LPA. You may work with several teams.' } },
];

describe('draft validity is stored, and every publish issue surfaces in the save answer (2.3.2)', () => {
  it.each(CASES.map((c) => [c.code, c.kind, c] as const))('%s (%s)', async (code, kind, c) => {
    const script = structuredClone(validScript());
    c.script?.(script);
    const base = defaultScorecard(script);
    const scorecard = c.scorecard ? c.scorecard(base, script) : base;
    const settings = validSettings({ name: 'Applied AI screen', ...c.settings });
    const spoken = { max_minutes: settings.max_minutes, role_name: settings.role_name, job_description: settings.job_description, candidate_facts: settings.candidate_facts };
    // Fixture check against S2 itself.
    const expected = validateForPublish({ script, scorecard: syncScorecard(script, scorecard), spoken });
    expect(issues(kind === 'error' ? expected.errors : expected.warnings), 'fixture does not produce the code').toContain(code);

    const res = await save(INT1, BOT_A, { revision: 4, script, scorecard, settings });
    expect(res.status).toBe(200);
    if (kind === 'error') {
      expect(issues(res.body.errors)).toContain(code);
      expect(res.body.valid).toBe(false);
      expect(bot(BOT_A).draft_valid).toBe(false);
    } else {
      expect(issues(res.body.warnings)).toContain(code);
      expect(res.body.valid).toBe(expected.errors.length === 0);
      expect(bot(BOT_A).draft_valid).toBe(expected.errors.length === 0);
    }
    grantedWritesOnly();
  });

  it('the answer lists exactly what the publish rules report (nothing invented, nothing dropped)', async () => {
    const script = validScript();
    script.intro.intro_text = 'Hi.';
    script.core.sections[0]!.title = '';
    script.qualifications.topics = [qualification({ pass_rule: '' })];
    const res = await save(INT1, BOT_A, { revision: 4, script });
    const expected = validateForPublish({ script, scorecard: syncScorecard(script, validScorecard(script)), spoken: { max_minutes: 30, role_name: 'Applied AI Engineer', job_description: '', candidate_facts: '' } });
    expect(issues(res.body.errors).sort()).toEqual(issues(expected.errors).sort());
    expect(issues(res.body.warnings).sort()).toEqual(issues(expected.warnings).sort());
  });

  it('a later valid save sets draft_valid back to true', async () => {
    const broken = validScript();
    broken.intro.intro_text = 'Hi.';
    expect((await save(INT1, BOT_A, { revision: 4, script: broken })).body.valid).toBe(false);
    expect(bot(BOT_A).draft_valid).toBe(false);
    const fixed = await save(INT1, BOT_A, { revision: 5, script: validScript() });
    expect(fixed.body.valid).toBe(true);
    expect(bot(BOT_A).draft_valid).toBe(true);
  });

  it('a generated question still waiting for its text saves (a generation failure never blocks a save)', async () => {
    const script = validScript();
    script.core.sections[0]!.topics[0]!.question = { mode: 'generated', text: '', from_sha: null };
    const res = await save(INT1, BOT_A, { revision: 4, script });
    expect(res.status).toBe(200);
    expect(issues(res.body.errors)).toContain('question_not_generated');
    expect(bot(BOT_A).draft_script).toEqual(script);
  });

  it('ids are stored as sent, stable across edits (2.3.3)', async () => {
    await save(INT1, BOT_A, { revision: 4 });
    const stored = bot(BOT_A).draft_script as ScriptV1Value;
    expect(stored.core.sections[0]!.id).toBe(SECTION_1);
    expect(stored.wrapup.topics[0]!.id).toBe(TOPIC_WRAP);
  });
});

// ─────────────────────────────────────────────────────────────────────────────────────────────
// Database limits on a save (0233: draft_script <= 262144 bytes and draft_scorecard <= 32768 bytes
// of jsonb text; text columns and jsonb cannot hold U+0000). The API answers them itself: 400,
// never a 503 from the database, and nothing is written.
// ─────────────────────────────────────────────────────────────────────────────────────────────

const codeOrIssue = (body: any): string[] => [errorCode(body), ...issues(body?.errors)].filter((c): c is string => typeof c === 'string');

/** Devanagari text of exactly `n` characters (three UTF-8 bytes each). */
const deva = (n: number) => 'क'.repeat(n);

/** 30 topics filled to their limits in Devanagari: valid for the draft rules, over the byte cap. */
function fullDevanagariScript(): ScriptV1Value {
  const base = validScript();
  const full = (id: string) => topic({
    id, title: deva(80), requirements: deva(1500), pass_rule: deva(300), depth: 'deep_dive',
    question: { mode: 'typed', text: deva(399) + '?', from_sha: null },
    levels: { strong_no: deva(300), no: deva(300), mixed: deva(300), yes: deva(300), strong_yes: deva(300), from_sha: 'a'.repeat(64) },
  });
  const sizes = [8, 8, 8, 5];
  let n = 0;
  base.core.sections = sizes.map((size, s) => ({
    id: `s_deva00000${s}`, title: deva(80), goal: deva(600),
    topics: Array.from({ length: size }, () => full(`t_deva${String(n++).padStart(6, '0')}`)),
  }));
  return base; // 29 core topics + the closing topic = 30
}

describe('database limits on a save', () => {
  it('fixture sanity: the Devanagari script passes the draft rules and is over the 262144-byte cap', async () => {
    const { validateDraft } = await import('../lib/r1/structured/script.js');
    const script = fullDevanagariScript();
    expect(validateDraft(script).ok).toBe(true);
    expect(Buffer.byteLength(jsonbText(script), 'utf8')).toBeGreaterThan(R1_BOTS_JSONB_CAPS.draft_script!);
  });

  it('30 full topics in Devanagari: 400 draft_too_large, not 503, and nothing is written', async () => {
    const before = JSON.stringify(bot(BOT_A));
    const script = fullDevanagariScript();
    const res = await save(INT1, BOT_A, { revision: 4, script, scorecard: defaultScorecard(script) });
    expect(res.status).toBe(400);
    expect(codeOrIssue(res.body)).toContain('draft_too_large');
    expect(JSON.stringify(bot(BOT_A))).toBe(before);
    expect(botsDb.writes.filter((w) => w.table === 'r1_bots')).toEqual([]);
  });

  it('30 full topics in plain ASCII fit the cap and save', async () => {
    const script = fullDevanagariScript();
    const ascii = JSON.parse(JSON.stringify(script).replace(/क/g, 'k')) as ScriptV1Value;
    expect(Buffer.byteLength(jsonbText(ascii), 'utf8')).toBeLessThanOrEqual(R1_BOTS_JSONB_CAPS.draft_script!);
    const res = await save(INT1, BOT_A, { revision: 4, script: ascii, scorecard: defaultScorecard(ascii) });
    expect(res.status).toBe(200);
  });

  it.each([
    ['the introduction', (s: ScriptV1Value) => { s.intro.intro_text = "I'll be talking with you today\u0000 about the role and your work."; }, {}],
    ['a topic title', (s: ScriptV1Value) => { s.core.sections[0]!.topics[0]!.title = 'System\u0000 design'; }, {}],
    ['the role name (a settings column)', () => undefined, { role_name: 'Applied\u0000 AI Engineer' }],
    ['the facts box (a settings column)', () => undefined, { candidate_facts: 'The team\u0000 is in Bengaluru.' }],
  ])('U+0000 in %s: 400 text_ill_formed, not 503, and nothing is written', async (_label, mutate, settings) => {
    const before = JSON.stringify(bot(BOT_A));
    const script = validScript();
    mutate(script);
    const res = await save(INT1, BOT_A, { revision: 4, script, settings: validSettings({ name: 'Applied AI screen', ...settings }) });
    expect(res.status).toBe(400);
    expect(codeOrIssue(res.body)).toContain('text_ill_formed');
    expect(JSON.stringify(bot(BOT_A))).toBe(before);
  });
});

describe('a save racing an archive', () => {
  it('answers 409 archived, not revision_conflict, and writes nothing over the archived bot', async () => {
    botsDb.beforeUpdate = (table, patch) => {
      if (table !== 'r1_bots' || !('draft_script' in patch)) return;
      const row = bot(BOT_A);
      Object.assign(row, { status: 'archived', archived_at: '2026-12-23T00:00:00.000Z', archived_by: INT1.id });
      botsDb.beforeUpdate = null;
    };
    const script = validScript();
    script.intro.intro_text = 'This text arrived just after the bot was archived in another tab.';
    const res = await save(INT1, BOT_A, { revision: 4, script });
    expect(res.status).toBe(409);
    expect(errorCode(res.body)).toBe('archived');
    expect((bot(BOT_A).draft_script as ScriptV1Value).intro.intro_text).not.toBe(script.intro.intro_text);
    expect(bot(BOT_A).draft_revision).toBe(4);
  });
});

describe('the starter script (design 2.3.4, S2 ruling P4)', () => {
  it('the starter introduction does not promise time for the candidate\'s own questions', async () => {
    const res = await request(appFor(INT1)).post('/api/r1-bots').set(AUTH).send({ name: 'Starter check', bot_type: 'structured' });
    expect(res.status).toBe(201);
    const row = botsDb.rows('r1_bots').find((b) => b.name === 'Starter check') as Row;
    const intro = (row.draft_script as ScriptV1Value).intro.intro_text;
    expect(intro.length).toBeGreaterThanOrEqual(20);
    expect(intro).not.toMatch(/your (own )?questions|time for (your )?(own )?questions|questions at the end/i);
  });
});
