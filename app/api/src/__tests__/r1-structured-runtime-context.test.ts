/**
 * Slice S6 (structured Lexy bots, API runtime): the worker context of a structured round
 * (`POST /api/internal/r1/context`, design v3 3.4, 4 "Always runs", 5.6, 8.1, 9.1 S6 "Context").
 *
 *  - The pin is read in every switch state; a pinned round answers today's body plus
 *    `interview_mode: 'structured_v1'` and `structured` with exactly the keys OpenAPI documents
 *    (R1StructuredContext / R1StructuredTopic / R1StructuredAnswerLine).
 *  - Nothing private crosses: no rating levels, no scorecard, no resume field or resume text, no
 *    contact detail, no draft, no raw job description or facts box.
 *  - Answer lines come only from the facts box (as written) and safe job-description sentences; a
 *    sentence about pay, a date or a promise never appears; at most 60 lines, each at most 300.
 *  - A personalised first ask appears only from a `ready` / `partial` preparation of the PINNED
 *    version whose text still passes the question-mode speech guard; otherwise the base question.
 *  - Capability: a pinned round and a worker without `structured_v1` is 409
 *    `r1_structured_worker_missing`, the start is given back once, and no role-play body is sent.
 */
import express from 'express';
import request from 'supertest';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({ db: { current: null as any } }));
vi.mock('../lib/supabase.js', () => ({
  supabase: {
    from: (table: string) => mocks.db.current.from(table),
    rpc: (fn: string, args: unknown) => mocks.db.current.rpc(fn, args),
  },
  RESUME_BUCKET: 'resumes_v2',
}));

import { r1InternalRouter } from '../routes/r1.js';
import { buildAnswerLines } from '../lib/r1/structured/answer-lines.js';
import { topicEstimateSeconds } from '../lib/r1/structured/estimate.js';
import { passesSpeechGuard } from '../lib/r1/structured/speech-guard.js';
import { B, levelsJson, type ScriptJson } from '../lib/r1/structured/__tests__/builders.js';
import { ROUND, SESSION, WORKER_SECRET } from './support/r1-candidate-harness.js';
import {
  BOT, CANDIDATE_FACTS, FACT_PAY, FACT_PLACE, JD_DATE, JD_PAY, JD_PROMISE, JD_SAFE, JD_SAFE_2, PRIVATE, ROLE_NAME, SWITCH_STATES,
  V1, V2, V2_ROLE_NAME, WORKER_ROOM, addBot, addStartedSession, createRuntimeDb, pin, publishAgain, round, runtimeTables,
  setSwitches, spokenOf, structuredScript, switchLabel, versionRow, type Row, type RuntimeDb, type Tables,
} from './support/r1-structured-runtime-world.js';

// ─────────────────────────────────────────────────────────────────────────────────────────────────
// ASSUMPTIONS (names and shapes the design does not fix; one place to align them)
//  A1. The capability is declared as `capabilities: ['structured_v1']` (an array, OpenAPI); an empty
//      array, another word, `null` or no key at all is "not declared".
//  A2. A preparation row's `questions` is `[{topic_id, text}]` (design 2.2), read only from a row of
//      the PINNED version with status `ready` or `partial`.
//  A3. A topic's `question_source` is the stored `question.mode` (`typed` | `generated`), or
//      `personalised` for a prepared first ask; `estimate_seconds` is the S2 table for its kind and
//      depth (`topicEstimateSeconds`).
//  A4. When the pinned version cannot be read the answer fails closed (503 `service_unavailable`),
//      as every other required read of this route does, and is never the role-play body.
//  A5. The give-back is the RPC `r1_structured_return_start({ p_session_id })` (0233 §6).
// ─────────────────────────────────────────────────────────────────────────────────────────────────

const ENV_KEYS = ['WORKER_CONTEXT_SECRET', 'R1_STAGED_ROLEPLAY_ENABLED', 'R1_STRUCTURED_BUILDER', 'R1_STRUCTURED_INTERVIEWS'];
const savedEnv: Record<string, string | undefined> = {};
const TODAY_KEYS = ['first_name', 'round_id', 'attempt_id', 'attempt', 'settings', 'recording'];
const STRUCTURED_KEYS = ['schema', 'bot_version_id', 'content_sha', 'max_minutes', 'role_name', 'intro', 'qualifications', 'sections', 'wrapup'];
const TOPIC_KEYS = ['id', 'kind', 'title', 'requirements', 'pass_rule', 'depth', 'question', 'question_source', 'estimate_seconds'];
const ATTEMPT_KEYS = ['round_id', 'attempt_number', 'persona_id', 'persona_version', 'persona_variant', 'content_sha'];
/** A personalised first ask that passes the question-mode guard. */
const SAFE_PERSONAL = 'When you built the vector search service, how did you choose between the index types?';
/** One that does not: praise, a pass claim and a pay figure (G7: the live guard refuses these). */
const UNSAFE_PERSONAL = 'Great work, you have passed this part! Would 15 lakh per year work for you?';

beforeEach(() => {
  for (const key of ENV_KEYS) savedEnv[key] = process.env[key];
  process.env.WORKER_CONTEXT_SECRET = WORKER_SECRET;
  delete process.env.R1_STAGED_ROLEPLAY_ENABLED;
  setSwitches({ builder: 'on', interviews: 'on' });
  vi.spyOn(console, 'error').mockImplementation(() => undefined);
  vi.spyOn(console, 'warn').mockImplementation(() => undefined);
});
afterEach(() => {
  vi.restoreAllMocks();
  for (const key of ENV_KEYS) {
    if (savedEnv[key] === undefined) delete process.env[key];
    else process.env[key] = savedEnv[key];
  }
});

/** A started session of a round pinned to BOT v1 (unless `arrange` says otherwise). */
function world(arrange: (tables: Tables) => void = (t) => { pin(t); }): { db: RuntimeDb; tables: Tables; app: express.Express } {
  const tables = runtimeTables();
  addBot(tables);
  addStartedSession(tables);
  arrange(tables);
  const db = createRuntimeDb(tables);
  mocks.db.current = db.client;
  const app = express();
  app.use(express.json());
  app.use('/api/internal/r1', r1InternalRouter);
  return { db, tables, app };
}

/** Leave the `capabilities` key out of the request (an older worker). */
const NO_KEY = Symbol('no capabilities key');
const ask = (app: express.Express, capabilities: unknown = ['structured_v1']) => request(app)
  .post('/api/internal/r1/context')
  .set('authorization', `Bearer ${WORKER_SECRET}`)
  .send({ room: WORKER_ROOM, ...(capabilities === NO_KEY ? {} : { capabilities }) });

/** Every key anywhere in a JSON value. */
function keysIn(value: unknown, out = new Set<string>()): Set<string> {
  if (Array.isArray(value)) value.forEach((item) => keysIn(item, out));
  else if (value !== null && typeof value === 'object') {
    for (const [key, inner] of Object.entries(value as Row)) {
      out.add(key);
      keysIn(inner, out);
    }
  }
  return out;
}

/** The topic as the worker must get it (3.4), from the version's script. */
function expectedTopic(topic: ScriptJson['intro']['topics'][number], over: Partial<Row> = {}): Row {
  return {
    id: topic.id, kind: topic.kind, title: topic.title, requirements: topic.requirements, pass_rule: topic.pass_rule,
    depth: topic.depth, question: topic.question.text, question_source: topic.question.mode,
    estimate_seconds: topicEstimateSeconds(topic.kind, topic.depth), ...over,
  };
}

function allTopics(structured: Row): Row[] {
  return [
    ...structured.intro.topics, ...structured.qualifications,
    ...structured.sections.flatMap((s: Row) => s.topics), ...structured.wrapup.topics,
  ];
}

describe('the pin is read in every switch state', () => {
  for (const state of SWITCH_STATES) {
    it(`${switchLabel(state)}: a pinned round with the capability gets the structured body`, async () => {
      setSwitches(state);
      const { app, db } = world();
      const response = await ask(app);
      expect(response.status, response.text).toBe(200);
      expect(response.body.interview_mode).toBe('structured_v1');
      expect(response.body.structured.bot_version_id).toBe(V1);
      expect(db.rpcCalls('r1_structured_return_start')).toEqual([]);
      expect(db.writes()).toEqual([]);
    });
  }
});

describe('the structured body (3.4, OpenAPI R1StructuredContext)', () => {
  it('is today\'s body plus interview_mode and structured: never roleplay_mode, the attempt as today', async () => {
    const { app, tables } = world();
    const response = await ask(app);
    expect(response.status).toBe(200);
    expect(Object.keys(response.body).sort()).toEqual([...TODAY_KEYS, 'interview_mode', 'structured'].sort());
    expect(response.body).not.toHaveProperty('roleplay_mode');
    expect(response.body).toMatchObject({ round_id: ROUND, attempt_id: SESSION, first_name: 'Ava', recording: { mode: 'off' } });
    // The attempt carries today's six fields only: the embedded pin read is removed before answering.
    expect(Object.keys(response.body.attempt).sort()).toEqual([...ATTEMPT_KEYS].sort());
    const stored = tables.interview_round_attempts![0]!;
    for (const key of ATTEMPT_KEYS) expect(response.body.attempt[key]).toEqual(stored[key]);
  });

  it('has exactly the documented keys at every level', async () => {
    const { app } = world();
    const { structured } = (await ask(app)).body;
    expect(Object.keys(structured).sort()).toEqual([...STRUCTURED_KEYS].sort());
    expect(Object.keys(structured.intro).sort()).toEqual(['intro_text', 'small_talk', 'topics']);
    expect(Array.isArray(structured.qualifications)).toBe(true);
    for (const section of structured.sections) expect(Object.keys(section).sort()).toEqual(['goal', 'id', 'title', 'topics']);
    expect(Object.keys(structured.wrapup).sort()).toEqual(['answer_candidate_questions', 'answer_lines', 'closing_note', 'topics']);
    for (const topic of allTopics(structured)) expect(Object.keys(topic).sort()).toEqual([...TOPIC_KEYS].sort());
    for (const line of structured.wrapup.answer_lines) expect(Object.keys(line).sort()).toEqual(['id', 'source', 'text']);
  });

  it('carries the pinned version\'s content, in script order, first asks as written', async () => {
    const { app, tables } = world();
    const version = tables.r1_bot_versions!.find((v) => v.id === V1)!;
    const script = version.script as ScriptJson;
    const { structured } = (await ask(app)).body;
    expect(structured).toMatchObject({
      // max_minutes retired in place (rulings R2.7): always 30, whatever the version stored (here 20).
      schema: 1, bot_version_id: V1, content_sha: version.content_sha, max_minutes: 30, role_name: ROLE_NAME,
      intro: { intro_text: script.intro.intro_text, small_talk: script.intro.small_talk },
      wrapup: { answer_candidate_questions: script.wrapup.answer_candidate_questions, closing_note: script.wrapup.closing_note },
    });
    expect(structured.intro.topics).toEqual(script.intro.topics.map((t) => expectedTopic(t)));
    expect(structured.qualifications).toEqual(script.qualifications.topics.map((t) => expectedTopic(t)));
    expect(structured.sections).toEqual(script.core.sections.map((s) => ({ id: s.id, title: s.title, goal: s.goal, topics: s.topics.map((t) => expectedTopic(t)) })));
    expect(structured.wrapup.topics).toEqual(script.wrapup.topics.map((t) => expectedTopic(t)));
  });

  it('carries no rating level, no scorecard, no draft, no resume field or text and no contact detail', async () => {
    const { app } = world();
    const response = await ask(app);
    const text = response.text;
    const keys = keysIn(response.body);
    for (const key of ['levels', 'scorecard', 'items', 'criteria', 'weight_bps', 'select_min', 'borderline_min', 'scorecard_sha',
      'personalise', 'job_description', 'candidate_facts', 'parsed', 'resume', 'resume_text', 'email', 'phone', 'draft_script']) {
      expect(keys.has(key), key).toBe(false);
    }
    const levels = levelsJson();
    for (const level of [levels.strong_no, levels.no, levels.mixed, levels.yes, levels.strong_yes]) expect(text).not.toContain(level);
    for (const secret of Object.values(PRIVATE)) expect(text).not.toContain(secret);
    expect(text).not.toContain('DRAFT-NEVER-SENT');
    expect(text).not.toMatch(/O'Neil|Candidate"/);
  });
});

describe('answer lines (3.4, decisions-3 A3, amendments A2 and A3)', () => {
  it('are the facts lines as written, then only safe job-description sentences', async () => {
    const { app } = world();
    const lines = (await ask(app)).body.structured.wrapup.answer_lines as Row[];
    expect(lines).toEqual(buildAnswerLines({ candidate_facts: CANDIDATE_FACTS, job_description: spokenOf().job_description }).lines);
    expect(lines.slice(0, 2)).toEqual([
      { id: 1, source: 'facts', text: FACT_PAY },
      { id: 2, source: 'facts', text: FACT_PLACE },
    ]);
    const texts = lines.map((line) => line.text);
    expect(texts).toContain(JD_SAFE);
    expect(texts).toContain(JD_SAFE_2);
    // Pay, a date and a promise from the job description never reach the worker, in any form.
    const all = JSON.stringify(lines);
    for (const dropped of [JD_PAY, JD_DATE, JD_PROMISE]) expect(all).not.toContain(dropped.slice(0, 30));
    expect(all).not.toMatch(/LPA|bonus|March|promise/i);
    for (const line of lines.filter((l) => l.source === 'jd')) expect(line.text).not.toMatch(/\d/);
    for (const line of lines) expect(line.text.length).toBeLessThanOrEqual(300);
  });

  it('are at most 60, facts first', async () => {
    const letters = (i: number) => String.fromCharCode(97 + (i % 26)) + String.fromCharCode(97 + Math.floor(i / 26));
    const facts = Array.from({ length: 70 }, (_, i) => `Fact ${letters(i)} about the team.`).join('\n');
    const { app } = world((t) => {
      t.r1_bot_versions = [];
      t.r1_bots = [];
      addBot(t, { versions: [versionRow(V1, BOT, 1, structuredScript(), undefined, spokenOf({ candidate_facts: facts }))] });
      pin(t);
    });
    const lines = (await ask(app)).body.structured.wrapup.answer_lines as Row[];
    expect(lines).toHaveLength(60);
    expect(lines.every((line) => line.source === 'facts')).toBe(true);
    expect(lines[0]!.text).toBe('Fact aa about the team.');
  });
});

describe('personalised first asks (section 4 "Always runs")', () => {
  const PERSONAL_TOPIC = B.comp;
  const prepared = (status: string, text: string, versionId: string = V1) => (t: Tables) => {
    pin(t);
    t.r1_round_preparations!.push({
      id: 'prep-1', round_id: ROUND, bot_version_id: versionId, status,
      questions: [{ topic_id: PERSONAL_TOPIC, text }], topic_failures: [], reason: null, model: 'deepseek-v4-flash',
    });
  };
  const topicOf = (structured: Row, id: string) => allTopics(structured).find((t) => t.id === id)!;
  const baseQuestion = () => (structuredScript().core.sections[0]!.topics.find((t) => t.id === PERSONAL_TOPIC)!).question.text;

  it('the fixtures mean what they say: one ask passes the question-mode guard, the other does not', () => {
    expect(passesSpeechGuard(SAFE_PERSONAL, 'question')).toBe(true);
    expect(passesSpeechGuard(UNSAFE_PERSONAL, 'question')).toBe(false);
  });

  for (const status of ['ready', 'partial']) {
    it(`a ${status} preparation of the pinned version that passes the guard is the first ask`, async () => {
      const { app } = world(prepared(status, SAFE_PERSONAL));
      const { structured } = (await ask(app)).body;
      expect(topicOf(structured, PERSONAL_TOPIC)).toMatchObject({ question: SAFE_PERSONAL, question_source: 'personalised' });
      // Only that topic changes.
      for (const topic of allTopics(structured).filter((t) => t.id !== PERSONAL_TOPIC)) expect(topic.question_source).not.toBe('personalised');
    });
  }

  it('a prepared text that no longer passes the guard is never spoken: the base question', async () => {
    const { app } = world(prepared('ready', UNSAFE_PERSONAL));
    const response = await ask(app);
    expect(topicOf(response.body.structured, PERSONAL_TOPIC)).toMatchObject({ question: baseQuestion(), question_source: 'typed' });
    expect(response.text).not.toContain('15 lakh');
  });

  for (const status of ['failed', 'no_resume', 'nothing_to_do']) {
    it(`a ${status} preparation gives the base question`, async () => {
      const { app } = world(prepared(status, SAFE_PERSONAL));
      const { structured } = (await ask(app)).body;
      expect(topicOf(structured, PERSONAL_TOPIC)).toMatchObject({ question: baseQuestion(), question_source: 'typed' });
    });
  }

  it('a preparation of another version (the bot published again) gives the base question', async () => {
    const { app } = world((t) => {
      publishAgain(t, BOT, versionRow(V2, BOT, 2));
      prepared('ready', SAFE_PERSONAL, V2)(t);
    });
    const { structured } = (await ask(app)).body;
    expect(structured.bot_version_id).toBe(V1);
    expect(topicOf(structured, PERSONAL_TOPIC)).toMatchObject({ question: baseQuestion(), question_source: 'typed' });
  });

  it('no preparation at all gives the base question: nothing waits for preparation', async () => {
    const { app, db } = world();
    const response = await ask(app);
    expect(response.status).toBe(200);
    expect(topicOf(response.body.structured, PERSONAL_TOPIC)).toMatchObject({ question: baseQuestion(), question_source: 'typed' });
    expect(db.writes()).toEqual([]);
  });
});

describe('a pinned round keeps its version (ruling Q6)', () => {
  for (const status of ['draft', 'archived'] as const) {
    it(`after the bot publishes v2 and is ${status === 'draft' ? 'taken offline' : 'archived'}, the context is still v1`, async () => {
      const { app, tables } = world((t) => {
        pin(t);
        publishAgain(t, BOT, versionRow(V2, BOT, 2, structuredScript(), undefined, spokenOf({ role_name: V2_ROLE_NAME, max_minutes: 30 })));
        Object.assign(t.r1_bots![0]!, { status, archived_at: status === 'archived' ? new Date().toISOString() : null, role_name: V2_ROLE_NAME });
      });
      const response = await ask(app);
      expect(response.status).toBe(200);
      const v1 = tables.r1_bot_versions!.find((v) => v.id === V1)!;
      expect(response.body.structured).toMatchObject({ bot_version_id: V1, content_sha: v1.content_sha, role_name: ROLE_NAME, max_minutes: 30 });
      expect(round(tables)).toMatchObject({ r1_bot_version_id: V1 });
    });
  }

  it('a pinned version that cannot be read fails closed and is never the mock call', async () => {
    const { app } = world((t) => { pin(t); t.r1_bot_versions = []; });
    const response = await ask(app);
    expect(response.status).toBe(503);
    expect(response.body).toEqual({ error: 'service_unavailable' });
  });
});

describe('capability (3.4, B2, V2-M1)', () => {
  for (const [label, capabilities] of [
    ['no capabilities key', NO_KEY], ['an empty list', []], ['another word', ['structured_v2']], ['null', null],
  ] as const) {
    it(`a pinned round and a worker with ${label}: 409 r1_structured_worker_missing, the start given back, no body`, async () => {
      const { app, db, tables } = world();
      const before = round(tables).starts_used;
      const response = await ask(app, capabilities);
      expect(response.status).toBe(409);
      expect(response.body).toEqual({ error: 'r1_structured_worker_missing' });
      expect(db.rpcCalls('r1_structured_return_start')).toEqual([{ p_session_id: SESSION }]);
      expect(round(tables).starts_used).toBe(before - 1);
      expect(tables.interview_round_attempts![0]!.r1_start_returned_at).not.toBeNull();
    });
  }

  it('the start is given back exactly once however often the old worker asks', async () => {
    const { app, tables } = world();
    const before = round(tables).starts_used;
    for (let i = 0; i < 3; i += 1) {
      const response = await ask(app, NO_KEY);
      expect(response.status).toBe(409);
      expect(response.body).toEqual({ error: 'r1_structured_worker_missing' });
    }
    expect(round(tables).starts_used).toBe(before - 1);
  });

  it('the refusal never carries any part of the role-play body', async () => {
    const { app } = world();
    const response = await ask(app, NO_KEY);
    for (const key of [...TODAY_KEYS, 'roleplay_mode', 'interview_mode', 'structured']) expect(response.body).not.toHaveProperty(key);
    expect(response.text).not.toMatch(/persona|p1|Ava/);
  });

  it('a role-play round with or without the capability is unaffected: today\'s body, no give-back', async () => {
    const bodies: string[] = [];
    for (const capabilities of [NO_KEY, ['structured_v1'], ['structured_v2']] as unknown[]) {
      const { app, db } = world(() => undefined);
      const response = await ask(app, capabilities);
      expect(response.status).toBe(200);
      expect(Object.keys(response.body)).toEqual(TODAY_KEYS);
      expect(db.rpcCalls('r1_structured_return_start')).toEqual([]);
      bodies.push(response.text);
    }
    expect(new Set(bodies).size).toBe(1);
  });
});

describe('the staged role-play flag never touches a structured round (m17)', () => {
  it('with R1_STAGED_ROLEPLAY_ENABLED on and the database not ready, a pinned round still gets the structured body, without roleplay_mode', async () => {
    process.env.R1_STAGED_ROLEPLAY_ENABLED = 'true';
    const { app } = world();
    const response = await ask(app);
    expect(response.status).toBe(200);
    expect(response.body.interview_mode).toBe('structured_v1');
    expect(response.body).not.toHaveProperty('roleplay_mode');
  });
});
