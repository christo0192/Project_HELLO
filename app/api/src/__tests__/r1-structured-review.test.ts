/**
 * Slice S7 (structured Lexy bots): the review projection a reviewer and a shared viewer read
 * (`GET /api/interview-rounds/:id/review`, lib/r1/review.ts) for a structured round, and the role-play
 * review unchanged (design v3 1.3, 3.2 "optional structured block", 6.6 "Review body", m11, M16; G7.6;
 * 9.1 S7 "Review projections for staff and shared viewer").
 *
 * The structured result is not hand-made: the fixture session is scored by `runR1Assessment` with a
 * fake model, then `readR1Review` reads the same in-memory database, as the route does.
 */
import { createHash } from 'node:crypto';
import { describe, expect, it, vi } from 'vitest';
import { runR1Assessment } from '../services/r1-assessment.js';
import { readR1Review } from '../lib/r1/review.js';
import type { R1StaffActor } from '../lib/r1/recording/access.js';
import { interviewRows, modelAnswer } from './support/r1-scorer.js';
import { R1_METRICS } from '../lib/r1/rubric.js';
import {
  BOT_NAME, NOW, OWNER_ID, ROLE_NAME, ROUND_ID, SESSION_ID,
  comp, createFakeModel, createStructuredDb, hasTurnFlag, mustHave, noSleep, objectsIn, quoteOf, rolePlayTables,
  scorecardFor, scriptWith, stableJson, structuredSession,
  type Row, type SessionSpec, type StructuredWorld,
} from './support/r1-structured-scoring-world.js';

// ─────────────────────────────────────────────────────────────────────────────────────────────────
// ASSUMPTIONS (names and shapes the design does not fix; align them here in one edit)
//  A1. The structured block is `body.structured` (3.2 "optional `structured` block"); it is absent for
//      a role-play round. Its inner keys are not fixed by the design: these tests read it as JSON
//      (titles, reasons, quotes, statuses, flags present or absent), never by key name, except that a
//      weight is any key containing "weight".
//  A2. `readR1Review(db, actor, roundId, nowMs)` learns of a shared viewer from `actor.shared === true`
//      (the flag `requireAuth` sets, lib/shared-viewer-routes.ts).
//  A3. For a structured round `body.candidate.role_title` is the bot's `role_name` (M16).
//  A4. The model answers `{ topics: [{topic_id, level, criteria, evidence, rationale}] }` (6.4).
// ─────────────────────────────────────────────────────────────────────────────────────────────────

const NOW_MS = Date.parse('2026-12-23T12:00:00Z');
const ADMIN: R1StaffActor = { id: OWNER_ID, appRole: 'admin', active: true };
const sharedActor = (): R1StaffActor => {
  const actor: R1StaffActor & { shared: boolean } = { id: '7e000000-0000-4000-8000-000000000001', appRole: 'viewer', active: true, shared: true };
  return actor;
};

const c1 = comp('rv1');
const c2 = comp('rv2');
const c3 = comp('rv3');
const skipped = comp('rv4');
const check = mustHave('rvchk');
const RATIONALE = (id: string) => `Reason for ${id.slice(2)}: explained the trade-offs clearly.`;
const PAY_LINE = 'The salary is 12 LPA.';

function spec(over: Partial<SessionSpec> = {}): SessionSpec {
  return {
    script: scriptWith({ checks: [check], sections: [{ name: 'rv', title: 'Retrieval work', topics: [c1, c2, c3, skipped] }] }),
    scorecard: scorecardFor([c1.id, c2.id, c3.id, skipped.id]),
    plans: { [skipped.id]: { status: 'skipped_time' } },
    extraBotTurns: [{ phase: 'core', text: PAY_LINE, afterTopic: c1.id }],
    // The worker lists the pay sentence as one of its model-worded turns (the audit reads only those).
    lexyModelTurnTexts: [PAY_LINE],
    ...over,
  };
}

async function scoredWorld(over: Partial<SessionSpec> = {}, levels = 4): Promise<{ world: StructuredWorld; row: Row }> {
  const world = structuredSession(spec(over));
  const model = createFakeModel(world, (id) => ({ level: id === check.id ? null : levels, rationale: RATIONALE(id) }));
  await runR1Assessment(SESSION_ID, { client: world.db.client, infer: model.infer, now: () => NOW, sleep: noSleep } as never);
  expect(world.tables.assessments).toHaveLength(1);
  const row = world.tables.assessments![0]!;
  // What r1_attach_assessment would have written on the round.
  Object.assign(world.tables.interview_rounds![0]!, { assessment_id: row.id, recommendation: row.recommendation, overall: row.overall_score });
  Object.assign(world.tables.candidates![0]!, { owner_id: OWNER_ID, role_id: world.tables.call_sessions![0]!.role_id, decision_use_blocked_at: null, skills: [], experience_years: 3, parsed: null });
  return { world, row };
}

async function review(world: StructuredWorld | { db: { client: unknown } }, actor: R1StaffActor = ADMIN): Promise<Row> {
  const result = await readR1Review(world.db.client as never, actor, ROUND_ID, NOW_MS);
  expect(result.kind).toBe('ok');
  return (result as { body: Row }).body;
}

const json = (value: unknown) => JSON.stringify(value ?? null);

/** Every key under `value` that names a weight and holds a value. */
function weightValues(value: unknown): unknown[] {
  return objectsIn(value).flatMap((o) => Object.entries(o).filter(([k, v]) => /weight/i.test(k) && v !== null && v !== undefined).map(([, v]) => v));
}

describe('the staff review of a structured round', () => {
  it('carries a structured block with per-topic levels, reasons, evidence quotes and the bot', async () => {
    const { world } = await scoredWorld();
    const body = await review(world);
    expect(body.structured).toBeDefined();
    const block = json(body.structured);
    for (const t of [c1, c2, c3]) {
      expect(block).toContain(t.title);
      expect(block).toContain(RATIONALE(t.id));
      expect(block).toContain(quoteOf(world.topicTurns.get(t.id)!.answerTexts[0]!));
    }
    expect(block).toContain(BOT_NAME);
    expect(block).toContain('Retrieval work');
    // Each rated topic's level (or its signal word, Yes for 4) is there.
    for (const t of [c1, c2, c3]) {
      const holder = objectsIn(body.structured).find((o) => Object.values(o).includes(t.title) || Object.values(o).includes(t.id));
      expect(holder, t.id).toBeDefined();
      expect(json(holder)).toMatch(/"level":4|"yes"|"Yes"|:4[,}]/);
    }
  });

  it('carries the verdict reasons the scorecard produced, and the coverage', async () => {
    const { world, row } = await scoredWorld();
    const body = await review(world);
    const block = json(body.structured);
    const reasons = row.raw.r1.structured.reasons as Array<{ text: string }>;
    expect(reasons.length).toBeGreaterThan(0);
    for (const reason of reasons) expect(block).toContain(reason.text);
  });

  it('lists skipped topics with their status', async () => {
    const { world } = await scoredWorld();
    const block = json((await review(world)).structured);
    expect(block).toContain(skipped.title);
    expect(block).toContain('skipped_time');
  });

  it('shows the must-have check with its live gate and after-call result', async () => {
    const { world } = await scoredWorld();
    const block = json((await review(world)).structured);
    expect(block).toContain(check.title);
    expect(block).toMatch(/"pass"/);
    expect(block).toMatch(/"met"/);
  });

  it('carries the audit flags of Lexy\'s turns, with the turn to link to', async () => {
    const { world } = await scoredWorld();
    const body = await review(world);
    const turn = world.turns.find((t) => t.text === PAY_LINE)!.turn_index;
    expect(hasTurnFlag(body.structured, turn, 'pay')).toBe(true);
  });

  it('names the role the candidate was interviewed for: the bot\'s role name (M16)', async () => {
    const { world } = await scoredWorld();
    const body = await review(world);
    expect(body.candidate.role_title).toBe(ROLE_NAME);
  });

  it('shows the staff weights of the rated topics', async () => {
    const { world } = await scoredWorld();
    expect(weightValues((await review(world)).structured).length).toBeGreaterThan(0);
  });

  it('a structured interview cut short says so, with no verdict', async () => {
    const { world } = await scoredWorld({
      plans: { [c2.id]: { status: 'not_reached' }, [c3.id]: { status: 'not_reached' }, [skipped.id]: { status: 'not_reached' } },
      endReason: 'candidate_left',
    });
    const body = await review(world);
    expect(json(body.structured)).toMatch(/cut_short|Cut short/);
    expect(body.assessment?.shown?.state).toBe('cut_short');
    expect(body.assessment?.shown?.recommendation).toBeNull();
  });

  it('while an appeal blocks decision use, the structured block carries no level, reason or quote', async () => {
    const { world } = await scoredWorld();
    world.tables.candidates![0]!.decision_use_blocked_at = '2026-12-23T11:00:00Z';
    const block = json((await review(world)).structured);
    for (const t of [c1, c2, c3]) {
      expect(block).not.toContain(RATIONALE(t.id));
      expect(block).not.toContain(quoteOf(world.topicTurns.get(t.id)!.answerTexts[0]!));
    }
  });

  it('after the candidate withdrew consent, the structured block carries no quote and no reason text', async () => {
    const { world } = await scoredWorld();
    world.tables.interview_round_consents!.push({ id: 'w1', round_id: ROUND_ID, withdrawn_at: '2026-12-23T11:00:00Z', proof: { decision: 'withdrawn' } });
    const block = json((await review(world)).structured);
    for (const t of [c1, c2, c3]) {
      expect(block).not.toContain(RATIONALE(t.id));
      expect(block).not.toContain(quoteOf(world.topicTurns.get(t.id)!.answerTexts[0]!));
    }
  });
});

describe('the shared viewer review of a structured round (m11)', () => {
  it('sees topic titles, signals, reasons and quotes', async () => {
    const { world } = await scoredWorld();
    const block = json((await review(world, sharedActor())).structured);
    for (const t of [c1, c2, c3]) {
      expect(block).toContain(t.title);
      expect(block).toContain(RATIONALE(t.id));
      expect(block).toContain(quoteOf(world.topicTurns.get(t.id)!.answerTexts[0]!));
    }
  });

  it('never sees requirements, pass rules, level texts or weights, anywhere in the answer', async () => {
    const { world } = await scoredWorld();
    const body = await review(world, sharedActor());
    const all = json(body);
    for (const t of [c1, c2, c3, skipped, check]) {
      expect(all).not.toContain(t.requirements);
    }
    expect(all).not.toContain(check.pass_rule);
    expect(all).not.toMatch(/LVL[1-5]-rv/);
    expect(weightValues(body.structured)).toEqual([]);
    expect(weightValues(body.assessment?.metric_results)).toEqual([]);
  });

  it('the staff answer of the same round does carry them (so the shared test is not vacuous)', async () => {
    const { world } = await scoredWorld();
    const staff = await review(world, ADMIN);
    expect(weightValues(staff.structured).length).toBeGreaterThan(0);
  });
});

describe('the role-play review is unchanged', () => {
  /** The role-play review body on main (2026-12-23) for the scorer fixture session, ids replaced. */
  const ROLEPLAY_REVIEW_SHA = '000e54ba2c110a8f7d8fa418992fbeb25e59019ed94cc47efb71d8370b1ede23';

  async function rolePlayReview(): Promise<{ body: Row; sha: string }> {
    const tables = rolePlayTables(true);
    const db = createStructuredDb(tables);
    const rows = interviewRows();
    const infer = vi.fn(async () => modelAnswer(rows, Object.fromEntries(R1_METRICS.map((m) => [m.key, 3]))));
    await runR1Assessment(SESSION_ID, { client: db.client, infer, now: () => NOW, sleep: noSleep, sentinel: 'SENTINEL' } as never);
    const row = tables.assessments![0]!;
    Object.assign(tables.interview_rounds![0]!, { assessment_id: row.id, recommendation: row.recommendation, overall: row.overall_score });
    Object.assign(tables.candidates![0]!, { owner_id: OWNER_ID, decision_use_blocked_at: null, skills: [], experience_years: 3, parsed: null, role_id: tables.call_sessions![0]!.role_id });
    const result = await readR1Review(db.client as never, ADMIN, ROUND_ID, NOW_MS);
    expect(result.kind).toBe('ok');
    const body = (result as { body: Row }).body;
    const text = stableJson(body).split(String(row.id)).join('ASSESSMENT');
    return { body, sha: createHash('sha256').update(text, 'utf8').digest('hex') };
  }

  it('has no structured block and the same body as on main', async () => {
    const { body, sha } = await rolePlayReview();
    expect(body.structured).toBeUndefined();
    expect(body.candidate.role_title).toBe('Sales Program Advisor');
    expect(sha).toBe(ROLEPLAY_REVIEW_SHA);
  });
});
