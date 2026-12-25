/**
 * No time pressure (orchestrator rulings 2026-12-25, R2.6; design notime v1 A7, section 6 "Candidate-
 * facing"; attack m4): the length the candidate's join page shows (`POST /api/r1/status`, `format`).
 *
 *   - the number is the ESTIMATE of the version the round runs, rounded up to whole minutes and capped
 *     at 60 (the safety stop): the pinned version for a pinned round, the bot's latest published
 *     version for a tied round not yet pinned;
 *   - the stored `spoken.max_minutes` (retired, R2.1) changes nothing;
 *   - no version at all (a round tied to a bot that was never published): today's structured text
 *     without a number;
 *   - a role-play round is answered exactly as today.
 * No consent or notice wording is touched (owner rule); nothing here reads it.
 *
 * Which tests wait for the new API (fail on main 8b6f4fee8, by design): every test whose name starts
 * with "NEW:". Every other test states a rule that holds today and must keep holding.
 *
 * ═════════════════════════════════════════════════════════════════════════════════════════════
 *  ASSUMED NAMES AND SHAPES
 *
 *  A1. `format` keeps today's key set for a structured round (r1-structured-runtime-status-list A1):
 *      {duration_minutes, camera_required: true, microphone_required: true, interviewer: 'ai',
 *      includes_role_play: false, interview_mode: 'structured_v1'}; only `duration_minutes` changes.
 *  A2. "Without a number" (R2.6) = the same structured `format` with `duration_minutes` null or
 *      absent, answered 200 (never the role-play format, never a 503).
 *  A3. The estimate is cached by version id in the API process (R2.6). Every test here uses its own
 *      version ids, so a process-wide cache can never carry a number from one test into another.
 * ═════════════════════════════════════════════════════════════════════════════════════════════
 */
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

import type express from 'express';
import { R1_FORMAT, type R1CandidateDeps } from '../routes/r1-candidate.js';
import { ScriptV1, type ScriptV1Value } from '../lib/r1/structured/script.js';
import { defaultScorecard } from '../lib/r1/structured/scorecard.js';
import { estimateScript } from '../lib/r1/structured/estimate.js';
import { LINK, NOW, buildHarness } from './support/r1-candidate-harness.js';
import {
  BOT, ROLE_NAME, V2_ROLE_NAME, addBot, createRuntimeDb, pin, publishAgain, round, runtimeTables, setSwitches, sha256, spokenOf, tie,
  versionRow, type Tables,
} from './support/r1-structured-runtime-world.js';
import { topic, validScript } from './support/r1-bots-fixtures.js';

// ─────────────────────────────────────────────────────────────────────────────────────────────
// Scripts with known estimates (the estimate table is unchanged, design 1.5)
// ─────────────────────────────────────────────────────────────────────────────────────────────

type Kind = 'competency' | 'criteria' | 'open_ended';
type Depth = 'minimal' | 'probing' | 'deep_dive';
const WORDS = ['search', 'billing', 'payments', 'alerts', 'storage', 'routing', 'pricing', 'ranking', 'reports', 'support', 'logging', 'signup'];
const D: [Kind, Depth] = ['competency', 'deep_dive'];
const OP: [Kind, Depth] = ['open_ended', 'probing'];
const CP: [Kind, Depth] = ['competency', 'probing'];
const OD: [Kind, Depth] = ['open_ended', 'deep_dive'];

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

/** 180 + 3 Deep competency + Probing open = 1620 s: exactly 27 minutes. */
const S_1620 = () => scriptOf(true, [[D], [D], [D, OP]]);
/** 100 + 3 Deep competency + Probing open + Light criteria = 1570 s: 26.2 minutes, shown as 27. */
const S_1570 = () => scriptOf(false, [[D, D, D, OP, ['criteria', 'minimal']]]);
/** 120 + 7 Deep competency + Deep open + Probing competency = 3600 s: 60 minutes. */
const S_3600 = () => scriptOf(false, [[D, D, D], [D, D, D], [D, OD, CP]]);
/** 3610 s: 61 minutes, shown as 60. */
const S_3610 = () => scriptOf(false, [[D, D, D], [D, D], [D, D], [OD, CP]]);
/** 4500 s: 75 minutes, shown as 60. */
const S_4500 = () => scriptOf(false, [[D, D, D, D], [D, D, D], [D, D, D, OP]]);

// ─────────────────────────────────────────────────────────────────────────────────────────────
// World
// ─────────────────────────────────────────────────────────────────────────────────────────────

const ROUND_2 = '20000000-0000-4000-8000-0000000000b2';
const LINK_2 = 'b2'.repeat(32);
const ENV_KEYS = ['R1_ENABLED', 'WORKER_CONTEXT_SECRET', 'R1_STAGED_ROLEPLAY_ENABLED', 'R1_STRUCTURED_BUILDER', 'R1_STRUCTURED_INTERVIEWS'];
const savedEnv: Record<string, string | undefined> = {};

/** A version id never used before in this process (A3). */
let versionCounter = 0;
function freshVersionId(): string {
  versionCounter += 1;
  return `b2000000-0000-4000-8000-${String(900_000_000 + versionCounter).padStart(12, '0')}`;
}
/** A published version of BOT with `script` and a stored `spoken.max_minutes` that must not matter. */
function version(script: ScriptV1Value, number = 1, spoken = spokenOf({ max_minutes: 10 })) {
  return versionRow(freshVersionId(), BOT, number, script as never, defaultScorecard(script) as never, spoken);
}

beforeEach(() => {
  for (const key of ENV_KEYS) savedEnv[key] = process.env[key];
  process.env.R1_ENABLED = 'true';
  delete process.env.R1_STAGED_ROLEPLAY_ENABLED;
  setSwitches({ builder: 'on', interviews: 'on' });
});
afterEach(() => {
  for (const key of ENV_KEYS) {
    if (savedEnv[key] === undefined) delete process.env[key];
    else process.env[key] = savedEnv[key];
  }
});

/** ROUND stays a role-play round; ROUND_2 (same candidate) is whatever `arrange` makes it. */
function world(arrange: (t: Tables) => void): express.Express {
  const tables = runtimeTables();
  tables.interview_rounds!.push({
    ...round(tables), id: ROUND_2, link_token_digest: sha256(LINK_2), created_at: new Date(NOW - 1_800_000).toISOString(),
  });
  arrange(tables);
  const db = createRuntimeDb(tables);
  mocks.db.current = db.client;
  return buildHarness(tables, { db: db.client as unknown as R1CandidateDeps['db'] }).app;
}

const status = (app: express.Express, token: string) => request(app).post('/api/r1/status').send({ token });
const structuredFormat = (minutes: number) => ({
  duration_minutes: minutes, camera_required: true, microphone_required: true, interviewer: 'ai', includes_role_play: false,
  interview_mode: 'structured_v1',
});

describe('sanity: the fixture estimates', () => {
  it.each([
    ['S_1620', S_1620, 1620], ['S_1570', S_1570, 1570], ['S_3600', S_3600, 3600], ['S_3610', S_3610, 3610], ['S_4500', S_4500, 4500],
  ] as const)('%s is %i s', (_name, make, seconds) => {
    expect(estimateScript(make()).total_seconds).toBe(seconds);
  });
});

describe('POST /api/r1/status: the estimate, rounded up, capped at 60 (R2.6)', () => {
  it('NEW: a pinned round whose version estimates 27 minutes shows 27 (its stored max_minutes 10 changes nothing)', async () => {
    const v = version(S_1620());
    const app = world((t) => { addBot(t, { versions: [v] }); pin(t, BOT, v.id, ROUND_2); });
    const res = await status(app, LINK_2);
    expect(res.status, res.text).toBe(200);
    expect(res.body.role_title).toBe(ROLE_NAME);
    expect(res.body.format).toEqual(structuredFormat(27));
  });

  it('NEW: 1570 s (26.2 minutes) is rounded UP to 27', async () => {
    const v = version(S_1570());
    const app = world((t) => { addBot(t, { versions: [v] }); pin(t, BOT, v.id, ROUND_2); });
    expect((await status(app, LINK_2)).body.format).toEqual(structuredFormat(27));
  });

  it('NEW: exactly 3600 s shows 60', async () => {
    const v = version(S_3600(), 1, spokenOf({ max_minutes: 30 }));
    const app = world((t) => { addBot(t, { versions: [v] }); pin(t, BOT, v.id, ROUND_2); });
    expect((await status(app, LINK_2)).body.format).toEqual(structuredFormat(60));
  });

  it('NEW: 3610 s (61 minutes) is capped at 60', async () => {
    const v = version(S_3610(), 1, spokenOf({ max_minutes: 30 }));
    const app = world((t) => { addBot(t, { versions: [v] }); pin(t, BOT, v.id, ROUND_2); });
    expect((await status(app, LINK_2)).body.format).toEqual(structuredFormat(60));
  });

  it('NEW: 75 minutes is capped at 60', async () => {
    const v = version(S_4500(), 1, spokenOf({ max_minutes: 30 }));
    const app = world((t) => { addBot(t, { versions: [v] }); pin(t, BOT, v.id, ROUND_2); });
    expect((await status(app, LINK_2)).body.format).toEqual(structuredFormat(60));
  });

  it('NEW: a tied round not yet pinned shows its bot\'s latest published version (27), not an older one (75)', async () => {
    const older = version(S_4500(), 1, spokenOf({ max_minutes: 30 }));
    const latest = version(S_1620(), 2, spokenOf({ max_minutes: 25, role_name: V2_ROLE_NAME }));
    const app = world((t) => { addBot(t, { versions: [older, latest] }); tie(t, BOT, 'job', ROUND_2); });
    const res = await status(app, LINK_2);
    expect(res.status, res.text).toBe(200);
    expect(res.body.role_title).toBe(V2_ROLE_NAME);
    expect(res.body.format).toEqual(structuredFormat(27));
  });

  it('NEW: a pinned round keeps its pinned version\'s number (27) after the bot publishes a 75-minute version', async () => {
    const pinned = version(S_1620());
    const newer = version(S_4500(), 2, spokenOf({ max_minutes: 30 }));
    const app = world((t) => {
      addBot(t, { versions: [pinned] });
      pin(t, BOT, pinned.id, ROUND_2);
      publishAgain(t, BOT, newer);
    });
    expect((await status(app, LINK_2)).body.format).toEqual(structuredFormat(27));
  });

  it('NEW: a round tied to a bot that was never published: 200, the structured text without a number', async () => {
    const app = world((t) => { addBot(t, { status: 'draft', versions: [], maxMinutes: 20 }); tie(t, BOT, 'send', ROUND_2); });
    const res = await status(app, LINK_2);
    expect(res.status, res.text).toBe(200);
    expect(res.body.format).toBeTruthy();
    expect(typeof res.body.format.duration_minutes).not.toBe('number');
    expect(res.body.format.includes_role_play).not.toBe(true);
    expect(res.body.format.interview_mode).toBe('structured_v1');
  });

  it('a role-play round is answered exactly as today', async () => {
    const v = version(S_4500());
    const app = world((t) => { addBot(t, { versions: [v] }); pin(t, BOT, v.id, ROUND_2); });
    const res = await status(app, LINK);
    expect(res.status, res.text).toBe(200);
    expect(res.body.format).toEqual(R1_FORMAT);
    expect(res.body.format).not.toHaveProperty('interview_mode');
  });

  it('the answer never names the bot, the version or the scorecard', async () => {
    const v = version(S_1620());
    const app = world((t) => { addBot(t, { versions: [v] }); pin(t, BOT, v.id, ROUND_2); });
    const res = await status(app, LINK_2);
    expect(res.text).not.toContain(BOT);
    expect(res.text).not.toContain(v.id);
    expect(res.text).not.toMatch(/scorecard|requirements|weight/i);
  });
});
