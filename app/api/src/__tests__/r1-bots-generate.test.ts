/**
 * Structured Lexy bots, slice S4: writing a question and rating levels in the builder (design v3
 * section 4, 3.2, m5; acceptance 9.1 S4 "generation bodies carry text (m5), one repair then 502,
 * rate limit, own breaker").
 *
 *   - the request is the TEXT the TA is editing (m5), and the model prompt carries that topic text
 *     and nothing personal: no candidate, no resume, no facts box, no other topic, no user;
 *   - `from_sha` equals questionSourceSha / levelsSourceSha of exactly those inputs;
 *   - a question must pass the validators of section 4 and the question-mode speech guard; one
 *     repair, then 502 generation_failed;
 *   - a rate limit (429) and the authoring runner's own breaker: authoring failures never open the
 *     role-play scorer's breaker or the shared default breaker;
 *   - a generation failure never blocks a save; generation itself writes nothing.
 *
 * The model is reached through global fetch (DeepSeek chat completions), as the R1 isolation suite
 * drives it, so the test holds whatever authoring module the builder wrote.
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
import { runDeepseek } from '../lib/deepseek.js';
import { createR1Infer, resetR1DeepseekRunnerForTests } from '../lib/r1/deepseek-runner.js';
import { levelsSourceSha, questionSourceSha } from '../lib/r1/structured/canonical.js';
import { passesSpeechGuard } from '../lib/r1/structured/speech-guard.js';
import { syncScorecard, type ScorecardV1Value } from '../lib/r1/structured/scorecard.js';
import type { ScriptV1Value } from '../lib/r1/structured/script.js';
import { botsDb, type Row } from './support/r1-bots-fake-db.js';
import {
  AUTH, BOT_A, INT1, JWT, TOPIC_CORE_2, modelAnswer, seedBot, stubModel, topic, validScript, validSettings,
} from './support/r1-bots-fixtures.js';

// ═════════════════════════════════════════════════════════════════════════════════════════════
//  ASSUMED NAMES AND SHAPES (the design does not fix these; align with the builder here, once)
//
//  G1. POST /:id/generate/question body {topic:{title, kind, requirements}, section_goal,
//      role_name, job_description}; answer 200 {text, from_sha}.
//  G2. POST /:id/generate/levels body {topic:{title, kind, requirements}, section_goal}; answer 200
//      {levels:{strong_no, no, mixed, yes, strong_yes, from_sha}} (from_sha may sit beside levels).
//  G3. The model answers JSON. A question is read from "question" (the fake also sends it as
//      "text"); levels from the five level keys (the fake also nests them under "levels").
//  G4. A failed generation answers 502 with code generation_failed; too many answers 429 (the
//      repo's per-user limiter shape) within 60 requests of one user.
//  G5. A failed provider call counts as the one attempt and gets the one repair (at most two model
//      calls per request, whatever went wrong).
//  G6. Generation writes nothing: the text goes back to the editor, which saves it (m5).
// ═════════════════════════════════════════════════════════════════════════════════════════════

function errorCode(body: any): string | undefined {
  if (typeof body?.error === 'string') return body.error;
  if (typeof body?.error?.code === 'string') return body.error.code;
  if (typeof body?.code === 'string') return body.code;
  return undefined;
}
function levelsOf(body: any): Row { return (body?.levels ?? {}) as Row; }
function levelsShaOf(body: any): unknown { return body?.levels?.from_sha ?? body?.from_sha; }

const questionAnswer = (q: string) => () => modelAnswer(JSON.stringify({ question: q, text: q }));
const levelsAnswer = (levels: Row) => () => modelAnswer(JSON.stringify({ ...levels, levels }));

// Markers that must never reach the model.
const CANDIDATE_NAME = 'Zephyrine Okonkwo-Marchetti';
const CANDIDATE_EMAIL = 'zephyrine.private@example.org';
const RESUME_MARKER = 'RESUMEMARKER-led-the-quasar-migration';
const FACTS_MARKER = 'FACTSMARKER salary band nine';
const OTHER_TOPIC_MARKER = 'OTHERTOPICMARKER wants kubernetes operators';

const TOPIC_BODY = { title: 'System design', kind: 'competency', requirements: 'Designs and ships reliable services at scale for millions of users every day.' };
const QUESTION_BODY = { topic: TOPIC_BODY, section_goal: 'Learn how the candidate builds production systems.', role_name: 'Platform Engineer', job_description: 'You may work with several teams.' };
const LEVELS_BODY = { topic: TOPIC_BODY, section_goal: 'Learn how the candidate builds production systems.' };

const GOOD_QUESTION = 'How did you keep that service reliable when traffic grew?';
const GOOD_REPAIR = 'What did you change first when that service started to struggle?';
const GOOD_LEVELS = { strong_no: 'No relevant work.', no: 'Little relevant work.', mixed: 'Some relevant work.', yes: 'Clear relevant work.', strong_yes: 'Deep relevant work.' };

function appFor(user: AuthUser) {
  return createApp({
    nodeEnv: 'test', webOrigin: 'http://localhost:5173',
    authDeps: { getUser: mockAuthGetUser(user, JWT) }, auditSinkOverride: async () => {},
  });
}
const genQuestion = (body: unknown = QUESTION_BODY) => request(appFor(INT1)).post(`/api/r1-bots/${BOT_A}/generate/question`).set(AUTH).send(body as object);
const genLevels = (body: unknown = LEVELS_BODY) => request(appFor(INT1)).post(`/api/r1-bots/${BOT_A}/generate/levels`).set(AUTH).send(body as object);
function bot(): Row { return botsDb.rows('r1_bots').find((b) => b.id === BOT_A) as Row; }

beforeEach(() => {
  const script = validScript();
  script.core.sections[0]!.topics.push(topic({ id: TOPIC_CORE_2, title: 'Operators', requirements: OTHER_TOPIC_MARKER }));
  const tables: Record<string, Row[]> = {
    candidates: [{ id: 'd0000000-0000-4000-8000-000000000001', owner_id: INT1.id, name: CANDIDATE_NAME, email: CANDIDATE_EMAIL, status: 'new', parsed: { summary: RESUME_MARKER } }],
    resumes: [{ id: 'r-1', candidate_id: 'd0000000-0000-4000-8000-000000000001', text_extracted: RESUME_MARKER }],
    audit_events: [],
  };
  seedBot(tables, { id: BOT_A, owner: INT1.id, name: 'Applied AI screen', script, settings: { candidate_facts: FACTS_MARKER } });
  botsDb.reset(tables);
  setRateLimitStore(new MemoryRateLimitStore());
  resetR1DeepseekRunnerForTests();
  vi.stubEnv('R1_ENABLED', 'true');
  vi.stubEnv('R1_STRUCTURED_BUILDER', 'on');
  vi.stubEnv('R1_STRUCTURED_INTERVIEWS', 'on');
  vi.stubEnv('RATE_LIMIT_IP', '100000');
  vi.stubEnv('RATE_LIMIT_DEFAULT', '100000');
  vi.stubEnv('DEEPSEEK_API_KEY', 'test-key-not-real');
});

afterEach(() => {
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
  resetR1DeepseekRunnerForTests();
});

describe('fixture sanity (not the builder)', () => {
  it('the good questions pass the question-mode guard; the bad one does not', () => {
    expect(passesSpeechGuard(GOOD_QUESTION, 'question')).toBe(true);
    expect(passesSpeechGuard(GOOD_REPAIR, 'question')).toBe(true);
    expect(passesSpeechGuard('Would fifteen thousand rupees a month work for you?', 'question')).toBe(false);
  });
});

describe('write a question (design 4, m5)', () => {
  it('answers the text and the from_sha of exactly the inputs sent, and writes nothing', async () => {
    const model = stubModel([questionAnswer(GOOD_QUESTION)]);
    const before = JSON.stringify(botsDb.tables);
    const res = await genQuestion();
    expect(res.status).toBe(200);
    expect(res.body.text).toBe(GOOD_QUESTION);
    expect(res.body.from_sha).toBe(questionSourceSha({
      title: TOPIC_BODY.title, kind: TOPIC_BODY.kind, requirements: TOPIC_BODY.requirements,
      section_goal: QUESTION_BODY.section_goal, role_name: QUESTION_BODY.role_name, job_description: QUESTION_BODY.job_description,
    }));
    expect(model.calls).toHaveLength(1);
    expect(JSON.stringify(botsDb.tables)).toBe(before);
  });

  it('works on unsaved text: the body\'s role name and job description, not the stored ones, make the sha', async () => {
    stubModel([questionAnswer(GOOD_QUESTION)]);
    expect(bot().role_name).not.toBe(QUESTION_BODY.role_name);
    const res = await genQuestion();
    expect(res.body.from_sha).not.toBe(questionSourceSha({
      ...TOPIC_BODY, section_goal: QUESTION_BODY.section_goal, role_name: bot().role_name, job_description: bot().job_description,
    }));
  });

  it('the model is given the topic text and nothing personal (no candidate, resume, facts, other topic or user)', async () => {
    const model = stubModel([questionAnswer(GOOD_QUESTION)]);
    await genQuestion();
    const prompt = model.calls.map((c) => c.body).join('\n');
    expect(prompt).toContain('Designs and ships reliable services');
    expect(prompt).toContain('System design');
    for (const marker of [CANDIDATE_NAME, CANDIDATE_EMAIL, RESUME_MARKER, FACTS_MARKER, OTHER_TOPIC_MARKER, INT1.email as string, INT1.id]) {
      expect(prompt, `the model request carries ${marker}`).not.toContain(marker);
    }
  });

  it('a question the speech guard refuses gets one repair; the stored text passes the guard', async () => {
    const model = stubModel([questionAnswer('Would fifteen thousand rupees a month work for you?'), questionAnswer(GOOD_REPAIR)]);
    const res = await genQuestion();
    expect(res.status).toBe(200);
    expect(res.body.text).toBe(GOOD_REPAIR);
    expect(passesSpeechGuard(res.body.text, 'question')).toBe(true);
    expect(model.calls).toHaveLength(2);
  });

  it.each([
    ['no question mark', 'Tell me about the hardest outage you handled.'],
    ['three question marks', 'What? Why? How did you test that system?'],
    ['under 15 characters', 'Why so?'],
    ['over 300 characters', `How did you ${'really '.repeat(50)}keep it reliable?`],
    ['a URL', 'Have you read https://example.com/jobs before applying here?'],
    ['an e-mail address', 'Did you write to hiring@example.com about this role before?'],
    ['braces', 'How did you handle the {service} outage last year?'],
    ['an 8-word run copied from the requirements', 'Do you designs and ships reliable services at scale for millions of users?'],
  ])('%s fails the validator: one repair, and the repaired text is answered', async (_label, bad) => {
    const model = stubModel([questionAnswer(bad), questionAnswer(GOOD_REPAIR)]);
    const res = await genQuestion();
    expect(res.status).toBe(200);
    expect(res.body.text).toBe(GOOD_REPAIR);
    expect(model.calls).toHaveLength(2);
  });

  it('two bad answers: 502 generation_failed after exactly one repair', async () => {
    const model = stubModel([questionAnswer('Would fifteen thousand rupees a month work for you?')]);
    const res = await genQuestion();
    expect(res.status).toBe(502);
    expect(errorCode(res.body)).toBe('generation_failed');
    expect(model.calls).toHaveLength(2);
    expect(JSON.stringify(res.body)).not.toContain('fifteen thousand');
  });

  it('a provider failure is a 502 too, with at most two calls (G5)', async () => {
    const model = stubModel([() => new Response('boom', { status: 503 })]);
    const res = await genQuestion();
    expect(res.status).toBe(502);
    expect(model.calls.length).toBeLessThanOrEqual(2);
  });

  it.each([
    ['no topic', { section_goal: '', role_name: 'X', job_description: '' }],
    ['a topic over the 1500-character requirements limit', { ...QUESTION_BODY, topic: { ...TOPIC_BODY, requirements: 'r'.repeat(1501) } }],
    ['a job description over 6000 characters', { ...QUESTION_BODY, job_description: 'j'.repeat(6001) }],
  ])('400 for %s, and no model call', async (_label, body) => {
    const model = stubModel([questionAnswer(GOOD_QUESTION)]);
    const res = await genQuestion(body);
    expect(res.status).toBe(400);
    expect(model.calls).toHaveLength(0);
  });
});

describe('write the rating levels (design 4)', () => {
  it('answers the five levels and from_sha = levelsSourceSha(requirements, section goal); writes nothing', async () => {
    const model = stubModel([levelsAnswer(GOOD_LEVELS)]);
    const before = JSON.stringify(botsDb.tables);
    const res = await genLevels();
    expect(res.status).toBe(200);
    expect(levelsOf(res.body)).toMatchObject(GOOD_LEVELS);
    expect(levelsShaOf(res.body)).toBe(levelsSourceSha({ requirements: TOPIC_BODY.requirements, section_goal: LEVELS_BODY.section_goal }));
    expect(model.calls).toHaveLength(1);
    expect(JSON.stringify(botsDb.tables)).toBe(before);
  });

  it('the model is given the requirements and goal, and nothing personal', async () => {
    const model = stubModel([levelsAnswer(GOOD_LEVELS)]);
    await genLevels();
    const prompt = model.calls.map((c) => c.body).join('\n');
    expect(prompt).toContain('Designs and ships reliable services');
    for (const marker of [CANDIDATE_NAME, CANDIDATE_EMAIL, RESUME_MARKER, FACTS_MARKER, OTHER_TOPIC_MARKER, INT1.email as string]) {
      expect(prompt).not.toContain(marker);
    }
  });

  it.each([
    ['a missing level', { strong_no: 'a', no: 'b', mixed: 'c', yes: 'd' }],
    ['an empty level', { ...GOOD_LEVELS, mixed: '' }],
    ['a level over 300 characters', { ...GOOD_LEVELS, yes: 'y'.repeat(301) }],
  ])('%s: one repair, then the good levels', async (_label, bad) => {
    const model = stubModel([levelsAnswer(bad as Row), levelsAnswer(GOOD_LEVELS)]);
    const res = await genLevels();
    expect(res.status).toBe(200);
    expect(levelsOf(res.body)).toMatchObject(GOOD_LEVELS);
    expect(model.calls).toHaveLength(2);
  });

  it('two bad answers: 502 generation_failed', async () => {
    const model = stubModel([levelsAnswer({ strong_no: 'a' })]);
    const res = await genLevels();
    expect(res.status).toBe(502);
    expect(errorCode(res.body)).toBe('generation_failed');
    expect(model.calls).toHaveLength(2);
  });
});

describe('rate limit and the authoring breaker', () => {
  it('a burst of generations from one user meets 429, and a refused request calls no model', async () => {
    const model = stubModel([questionAnswer(GOOD_QUESTION)]);
    const statuses: number[] = [];
    for (let i = 0; i < 60; i += 1) {
      const res = await genQuestion();
      statuses.push(res.status);
      if (res.status === 429) break;
    }
    expect(statuses).toContain(429);
    const answered = statuses.filter((s) => s === 200).length;
    expect(model.calls.length).toBe(answered);
  });

  it('authoring failures open neither the role-play scorer\'s breaker nor the shared default one', async () => {
    stubModel([() => new Response('boom', { status: 503 })]);
    for (let i = 0; i < 10; i += 1) {
      const res = await genQuestion();
      expect([429, 502]).toContain(res.status);
    }
    vi.restoreAllMocks();
    const ok = stubModel([() => modelAnswer('{"results":[]}')]);
    // The role-play scorer's process-wide R1 runner still reaches the provider.
    await expect(createR1Infer()('prompt')).resolves.toEqual({ results: [] });
    // The shared default runner (resume parsing, phone scoring) too.
    await expect(runDeepseek('hello')).resolves.toBe('{"results":[]}');
    expect(ok.calls).toHaveLength(2);
  });
});

describe('a generation failure never blocks a save', () => {
  it('after a 502, saving the draft (with the question still waiting) works', async () => {
    stubModel([() => new Response('boom', { status: 503 })]);
    expect((await genQuestion()).status).toBe(502);
    const script = structuredClone(bot().draft_script) as ScriptV1Value;
    script.core.sections[0]!.topics[0]!.question = { mode: 'generated', text: '', from_sha: null };
    const res = await request(appFor(INT1)).put(`/api/r1-bots/${BOT_A}/draft`).set(AUTH).send({
      revision: bot().draft_revision, script, scorecard: syncScorecard(script, bot().draft_scorecard as ScorecardV1Value),
      settings: validSettings({ name: 'Applied AI screen', candidate_facts: FACTS_MARKER }),
    });
    expect(res.status).toBe(200);
    expect(bot().draft_script).toEqual(script);
  });

  it('a save makes no model call of its own', async () => {
    const model = stubModel([questionAnswer(GOOD_QUESTION)]);
    const script = structuredClone(bot().draft_script) as ScriptV1Value;
    script.core.sections[0]!.topics[0]!.question = { mode: 'generated', text: '', from_sha: null };
    await request(appFor(INT1)).put(`/api/r1-bots/${BOT_A}/draft`).set(AUTH).send({
      revision: bot().draft_revision, script, scorecard: syncScorecard(script, bot().draft_scorecard as ScorecardV1Value),
      settings: validSettings({ name: 'Applied AI screen' }),
    });
    expect(model.calls).toHaveLength(0);
  });
});
