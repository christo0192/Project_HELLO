/**
 * Slice S6 (structured Lexy bots, API runtime): what the candidate's status and the staff lists say
 * about a structured round (design v3 3.2 "Changed existing routes", 3.5, 1.2 item 6, 7.6, M16;
 * OpenAPI r1CandidateStatus `format`, listR1InterviewRounds `bot`, the queue's `bot_name`; 9.1 S6
 * "Status: structured role_title and format").
 *
 *  - `POST /api/r1/status` of a round with an explicit (tied) or pinned bot: `role_title` is the bot's
 *    role name and `format` is R1_STRUCTURED_FORMAT with the bot's minutes; a role-play round is
 *    answered exactly as today.
 *  - `GET /api/candidates/:id/interview-rounds`: `bot: {id, name, version}` on a structured round
 *    (version null until the pin); no `bot` key on a role-play round.
 *  - `GET /api/interview-rounds`: `bot_name` on a structured row; none on a role-play row.
 */
import express, { type NextFunction, type Request, type Response } from 'express';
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

import { r1Router } from '../routes/r1.js';
import { R1_FORMAT, type R1CandidateDeps } from '../routes/r1-candidate.js';
import { estimateScript, spokenMinutes } from '../lib/r1/structured/estimate.js';
import { ScriptV1 } from '../lib/r1/structured/script.js';
import { topic as builderTopic } from '../lib/r1/structured/__tests__/builders.js';
import { CANDIDATE, LINK, NOW, ROUND, buildHarness } from './support/r1-candidate-harness.js';
import {
  BOT, BOT_NAME, OWNER, ROLE_NAME, STRANGER, SWITCH_STATES, V1, V2, V2_ROLE_NAME, addBot, createRuntimeDb, pin, publishAgain,
  round, runtimeTables, setSwitches, sha256, spokenOf, structuredScript, switchLabel, tie, versionRow,
  type Row, type RuntimeDb, type Tables,
} from './support/r1-structured-runtime-world.js';

// ─────────────────────────────────────────────────────────────────────────────────────────────────
// ASSUMPTIONS (names and shapes the design does not fix; one place to align them)
//  A1. R1_STRUCTURED_FORMAT = {duration_minutes, camera_required: true, microphone_required: true,
//      interviewer: 'ai', includes_role_play: false, interview_mode: 'structured_v1'} (3.5), in that
//      key set and no other.
//  A2. The reading most protective of the candidate: a tied round that is not pinned yet shows what it
//      will run, the bot's LATEST published version (publishing applies to booked, not started
//      interviews, ruling Q11); a pinned round shows its pinned version.
//  A3. `bot.version` is the version NUMBER (`r1_bot_versions.version`), null until the pin; `bot.name`
//      is the bot's name now.
// ─────────────────────────────────────────────────────────────────────────────────────────────────

const ROUND_2 = '20000000-0000-4000-8000-0000000000a2';
const LINK_2 = 'a2'.repeat(32);
const ENV_KEYS = ['R1_ENABLED', 'WORKER_CONTEXT_SECRET', 'R1_STAGED_ROLEPLAY_ENABLED', 'R1_STRUCTURED_BUILDER', 'R1_STRUCTURED_INTERVIEWS'];
const savedEnv: Record<string, string | undefined> = {};
const STATUS_KEYS = ['round_status', 'expires_at', 'availability', 'attempts_allowed', 'attempts_remaining', 'starts_remaining', 'consent', 'live_attempt', 'can_start', 'role_title', 'format', 'audience'];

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
function world(arrange: (t: Tables) => void = () => undefined): { db: RuntimeDb; tables: Tables; candidate: express.Express; staff: (role: 'admin' | 'viewer', id?: string) => express.Express } {
  const tables = runtimeTables();
  addBot(tables);
  tables.interview_rounds!.push({
    ...round(tables), id: ROUND_2, link_token_digest: sha256(LINK_2), created_at: new Date(NOW - 1_800_000).toISOString(),
  });
  arrange(tables);
  const db = createRuntimeDb(tables);
  mocks.db.current = db.client;
  const h = buildHarness(tables, { db: db.client as unknown as R1CandidateDeps['db'] });
  const staff = (role: 'admin' | 'viewer', id = STRANGER) => {
    const app = express();
    app.use(express.json());
    app.use((req: Request, _res: Response, next: NextFunction) => {
      (req as any).authUser = { id, appRole: role, active: true };
      next();
    });
    app.use('/api', r1Router);
    return app;
  };
  return { db, tables, candidate: h.app, staff };
}

// No time pressure (rulings R2.6): the join page's minutes are the ESTIMATE of the version the round is
// pinned or tied to, rounded up and capped at 60 (the stored spoken.max_minutes is retired and never read).
const minutesOf = (script: unknown): number => spokenMinutes(estimateScript(ScriptV1.parse(script)).total_seconds);
/** structuredScript() plus one Deep competency topic: 700 + 420 = 1120 s, 19 minutes. */
const longerScript = () => {
  const script = structuredScript();
  script.core.sections[0]!.topics.push(builderTopic('deep1', 'competency', 'deep_dive'));
  return script;
};
const structuredFormat = (minutes: number | null) => ({
  duration_minutes: minutes, camera_required: true, microphone_required: true, interviewer: 'ai', includes_role_play: false,
  interview_mode: 'structured_v1',
});
const status = (app: express.Express, token: string) => request(app).post('/api/r1/status').send({ token });

describe('POST /api/r1/status', () => {
  for (const state of SWITCH_STATES) {
    describe(switchLabel(state), () => {
      beforeEach(() => { setSwitches(state); });

      it('a round tied by a send: the bot\'s role name and the structured format with its minutes', async () => {
        const w = world((t) => { tie(t, BOT, 'send', ROUND_2); });
        const response = await status(w.candidate, LINK_2);
        expect(response.status).toBe(200);
        expect(Object.keys(response.body)).toEqual(STATUS_KEYS);
        expect(response.body.role_title).toBe(ROLE_NAME);
        expect(response.body.format).toEqual(structuredFormat(minutesOf(structuredScript())));
        expect(response.body.format.duration_minutes).toBe(12);
      });

      it('a pinned round: its pinned version\'s role name and estimate, even after the bot published again', async () => {
        const w = world((t) => {
          pin(t, BOT, V1, ROUND_2);
          publishAgain(t, BOT, versionRow(V2, BOT, 2, longerScript(), undefined, spokenOf({ role_name: V2_ROLE_NAME, max_minutes: 30 })));
          Object.assign(t.r1_bots![0]!, { role_name: V2_ROLE_NAME, max_minutes: 30 });
        });
        const response = await status(w.candidate, LINK_2);
        expect(response.body.role_title).toBe(ROLE_NAME);
        expect(response.body.format).toEqual(structuredFormat(12));
      });

      it('a role-play round: today\'s role title and format, no interview_mode', async () => {
        const w = world((t) => { tie(t, BOT, 'send', ROUND_2); });
        const response = await status(w.candidate, LINK);
        expect(response.status).toBe(200);
        expect(Object.keys(response.body)).toEqual(STATUS_KEYS);
        expect(response.body.role_title).toBe('Sales Program Advisor');
        expect(response.body.format).toEqual(R1_FORMAT);
        expect(response.body.format).not.toHaveProperty('interview_mode');
      });
    });
  }

  it('a tied, unpinned round shows what it will run: the bot\'s latest published version', async () => {
    const w = world((t) => {
      tie(t, BOT, 'send', ROUND_2);
      publishAgain(t, BOT, versionRow(V2, BOT, 2, longerScript(), undefined, spokenOf({ role_name: V2_ROLE_NAME, max_minutes: 25 })));
      Object.assign(t.r1_bots![0]!, { role_name: V2_ROLE_NAME, max_minutes: 25 });
    });
    const response = await status(w.candidate, LINK_2);
    expect(response.body.role_title).toBe(V2_ROLE_NAME);
    expect(response.body.format).toEqual(structuredFormat(minutesOf(longerScript())));
    expect(response.body.format.duration_minutes).toBe(19);
  });

  it('never names the bot, its id, the scorecard or anything private to the candidate', async () => {
    const w = world((t) => { pin(t, BOT, V1, ROUND_2); });
    const response = await status(w.candidate, LINK_2);
    expect(response.text).not.toContain(BOT);
    expect(response.text).not.toContain(BOT_NAME);
    expect(response.text).not.toContain(V1);
    expect(response.text).not.toMatch(/scorecard|requirements|weight/i);
  });
});

describe('GET /api/candidates/:id/interview-rounds', () => {
  const listed = async (w: ReturnType<typeof world>, role: 'admin' | 'viewer' = 'viewer') => {
    const response = await request(w.staff(role)).get(`/api/candidates/${CANDIDATE}/interview-rounds`);
    expect(response.status).toBe(200);
    return new Map<string, Row>((response.body.rounds as Row[]).map((r) => [String(r.id), r]));
  };

  for (const state of SWITCH_STATES) {
    it(`${switchLabel(state)}: a tied round carries bot {id, name, version: null}; a role-play round has no bot key`, async () => {
      setSwitches(state);
      const rounds = await listed(world((t) => { tie(t, BOT, 'job', ROUND_2); }));
      expect(rounds.get(ROUND_2)!.bot).toEqual({ id: BOT, name: BOT_NAME, version: null });
      expect(rounds.get(ROUND)!).not.toHaveProperty('bot');
    });
  }

  it('a pinned round carries the pinned version number, not the latest', async () => {
    const rounds = await listed(world((t) => {
      pin(t, BOT, V1, ROUND_2);
      publishAgain(t, BOT, versionRow(V2, BOT, 2));
    }));
    expect(rounds.get(ROUND_2)!.bot).toEqual({ id: BOT, name: BOT_NAME, version: 1 });
  });

  it('the rest of each round is answered as before', async () => {
    const plain = await listed(world());
    const tied = await listed(world((t) => { pin(t, BOT, V1, ROUND_2); }));
    const { bot: _bot, ...rest } = tied.get(ROUND_2)!;
    expect(rest).toEqual(plain.get(ROUND_2));
    expect(tied.get(ROUND)).toEqual(plain.get(ROUND));
  });
});

describe('GET /api/interview-rounds (the R1 interviews queue)', () => {
  for (const state of SWITCH_STATES) {
    it(`${switchLabel(state)}: a structured row carries bot_name; a role-play row has none`, async () => {
      setSwitches(state);
      const w = world((t) => { pin(t, BOT, V1, ROUND_2); });
      const response = await request(w.staff('admin', OWNER)).get('/api/interview-rounds');
      expect(response.status, response.text).toBe(200);
      const rows = new Map<string, Row>((response.body.rounds as Row[]).map((r) => [String(r.id), r]));
      expect(rows.get(ROUND_2)!.bot_name).toBe(BOT_NAME);
      expect(rows.get(ROUND)!).not.toHaveProperty('bot_name');
    });
  }

  it('a tied, not yet pinned row carries bot_name too', async () => {
    const w = world((t) => { tie(t, BOT, 'job', ROUND_2); });
    const response = await request(w.staff('admin', OWNER)).get('/api/interview-rounds');
    const row = (response.body.rounds as Row[]).find((r) => r.id === ROUND_2)!;
    expect(row.bot_name).toBe(BOT_NAME);
  });
});
