/**
 * Slice S7 (structured Lexy bots): which path scores a session, what the verdict is built from, that
 * every interview ends with a stored result, and that the automatic status follows the verdict exactly
 * as for the mock call (design v3 sections 6.4, 6.5, 6.6, 9.1 S7; decisions-3 A2; rulings V1 to V7,
 * G7.5, G7.7 f, G8 of s2-review-rulings.md).
 *
 * Written from the design by the independent test writer. The role-play ("mock call") cases also run
 * against main today and pin its prompt and stored row byte for byte.
 */
import { createHash } from 'node:crypto';
import { afterEach, beforeEach, describe, expect, it, vi, type Mock } from 'vitest';

vi.mock('../lib/r1/structured/scorecard.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../lib/r1/structured/scorecard.js')>();
  return { ...actual, applyScorecard: vi.fn(actual.applyScorecard) };
});

import { applyScorecard } from '../lib/r1/structured/scorecard.js';
import { runR1Assessment } from '../services/r1-assessment.js';
import { r1ShownVerdictOfRow } from '../lib/r1/verdict.js';
import { r1ScoringModel } from '../lib/r1/deepseek-runner.js';
import { interviewRows, modelAnswer } from './support/r1-scorer.js';
import { R1_METRICS } from '../lib/r1/rubric.js';
import {
  BOT_ID, NOW, ROUND_ID, SESSION_ID, VERSION_ID,
  comp, createFakeModel, createStructuredDb, criteriaTopic, defaultEvidence, metricOf, mustHave, noSleep,
  rolePlayTables, scorecardFor, scriptWith, stableJson, structuredSession,
  type Behaviour, type Row, type SessionSpec, type StructuredWorld,
} from './support/r1-structured-scoring-world.js';

// ─────────────────────────────────────────────────────────────────────────────────────────────────
// ASSUMPTIONS (names and shapes the design does not fix; align them here in one edit)
//  A1. `runR1Assessment(sessionId, options)` is the one entry for both paths (design 6.4). The
//      structured path uses the existing seams: `options.infer` (one JSON answer per prompt),
//      `options.now` (its clock), `options.sleep` (the final-ledger wait), `options.finalAttempt`.
//  A2. The model's answer to one structured prompt is `{ topics: [{topic_id, level, criteria,
//      evidence: ["T12: words"], rationale}] }` (6.4 "Per-topic output"); a must-have check and a
//      criteria topic answer `criteria: 'met' | 'not_met' | 'unclear'`, other topics a `level` 1..5.
//  A3. The prompt of a part names the ids of exactly its topics (the model must return `topic_id`).
//  A4. Placeholders keep `raw.r1.outcome`: `too_little_interview`, `no_candidate_speech`,
//      `scoring_failed` (6.4); a structured row carries `raw.r1.structured.schema === 1`.
//  A5. `metric_results` has one entry per topic with `metricKey` = topic id and `level` (6.6).
//  A6. `applyScorecard(levels, ledger, scorecard, gate, titles?)` is imported from
//      `lib/r1/structured/scorecard.ts` (S2), and the must-have review reaches it as
//      `gate.checks: [{topic_id, result, confirmed}]` (the S2 contract).
// ─────────────────────────────────────────────────────────────────────────────────────────────────

const applySpy = applyScorecard as unknown as Mock;

function run(world: StructuredWorld, infer: (prompt: string) => Promise<unknown>, over: Record<string, unknown> = {}) {
  return runR1Assessment(SESSION_ID, {
    client: world.db.client, infer, now: () => NOW, sleep: noSleep, sentinel: 'SENTINEL', ...over,
  } as Parameters<typeof runR1Assessment>[1]);
}

/** Three rated competency topics in one section, one must-have check, one criteria topic set to Reject. */
function standardSpec(over: Partial<SessionSpec> = {}): SessionSpec {
  const script = scriptWith({
    checks: [mustHave('chk1')],
    sections: [{ name: 'sec1', topics: [comp('c1'), comp('c2'), comp('c3'), criteriaTopic('cr1')] }],
  });
  const scorecard = scorecardFor([comp('c1').id, comp('c2').id, comp('c3').id], [{ id: criteriaTopic('cr1').id, effect: 'reject' }]);
  return { script, scorecard, ...over };
}

const ID = {
  chk: mustHave('chk1').id, c1: comp('c1').id, c2: comp('c2').id, c3: comp('c3').id, cr: criteriaTopic('cr1').id,
};

function stored(world: StructuredWorld): Row {
  const rows = world.tables.assessments ?? [];
  expect(rows).toHaveLength(1);
  return rows[0]!;
}

function verdictCalls(world: StructuredWorld): Array<Record<string, any>> {
  return world.db.rpcCalls.filter((c) => c.fn === 'r1_apply_status_effect' && c.args.p_recommendation !== 'human_review').map((c) => c.args);
}

function attachCall(world: StructuredWorld): Record<string, any> {
  const call = world.db.rpcCalls.find((c) => c.fn === 'r1_attach_assessment');
  expect(call).toBeDefined();
  return call!.args;
}

/** The last call of the spied `applyScorecard`: [levels, ledger, scorecard, gate, titles]. */
function lastApply(): any[] {
  expect(applySpy).toHaveBeenCalled();
  return applySpy.mock.calls[applySpy.mock.calls.length - 1]!;
}

beforeEach(() => {
  applySpy.mockClear();
});
afterEach(() => {
  delete process.env.R1_STRUCTURED_INTERVIEWS;
  delete process.env.R1_STRUCTURED_BUILDER;
});

// ── Routing ────────────────────────────────────────────────────────────────────────────────────

const ROLEPLAY_SCORES = Object.fromEntries(R1_METRICS.map((metric, i) => [metric.key, [3, 2, 3, 4, 3][i % 5]!]));

async function rolePlayRun(withRound: boolean) {
  const tables = rolePlayTables(withRound);
  const db = createStructuredDb(tables);
  const rows = interviewRows();
  const prompts: string[] = [];
  const infer = vi.fn(async (prompt: string) => {
    prompts.push(prompt);
    return modelAnswer(rows, ROLEPLAY_SCORES);
  });
  const result = await runR1Assessment(SESSION_ID, { client: db.client, infer, now: () => NOW, sentinel: 'SENTINEL', sleep: noSleep } as never);
  const row = { ...tables.assessments![0]! };
  delete row.id;
  delete row.created_at;
  const model = r1ScoringModel();
  const canonical = stableJson(row).split(model).join('MODEL');
  return { prompts, result, row, db, rowSha: sha(canonical), promptSha: sha(prompts.join('\n=====\n')) };
}

function sha(text: string): string {
  return createHash('sha256').update(text, 'utf8').digest('hex');
}

/**
 * The role-play prompt and stored row, computed on main before S7 (2026-12-23) from the fixture
 * session of `support/r1-scorer.ts`, with the scoring model name replaced by MODEL. Any S7 change
 * that alters either is a change to the mock call's scoring.
 */
const ROLEPLAY_PROMPT_SHA = 'cc33b40182ed8060f83d64536c4db4f923737af2c454ecb1f4513997513af09e';
const ROLEPLAY_ROW_SHA = 'b7b26cea0a77e711860f598033c91001ba725f1c9c34ba93642ed23d7f85179d';

describe('routing: the mock call is scored exactly as today', () => {
  it('a role-play round (no pin) gives the same three prompts and the same stored row as on main', async () => {
    const { prompts, result, rowSha, promptSha } = await rolePlayRun(true);
    expect(prompts).toHaveLength(3);
    expect(result).toMatchObject({ recommendation: 'hold', reused: false, attach: 'ok' });
    expect(promptSha).toBe(ROLEPLAY_PROMPT_SHA);
    expect(rowSha).toBe(ROLEPLAY_ROW_SHA);
  });

  it('a role-play session whose round row cannot be read joined to a pin is still the mock call, unchanged', async () => {
    const { rowSha, promptSha } = await rolePlayRun(false);
    expect(promptSha).toBe(ROLEPLAY_PROMPT_SHA);
    expect(rowSha).toBe(ROLEPLAY_ROW_SHA);
  });

  it('the structured switch on does not change the mock call (the branch reads round data, never a switch)', async () => {
    process.env.R1_STRUCTURED_INTERVIEWS = 'on';
    process.env.R1_STRUCTURED_BUILDER = 'on';
    const { rowSha, promptSha, db } = await rolePlayRun(true);
    expect(promptSha).toBe(ROLEPLAY_PROMPT_SHA);
    expect(rowSha).toBe(ROLEPLAY_ROW_SHA);
    // A role-play round never reads a structured ledger.
    expect(db.reads.map(([table]) => table)).not.toContain('r1_structured_runs');
  });

  it('the role-play verdict and status effect are as before (attach then apply, the verdict acts)', async () => {
    const { db } = await rolePlayRun(true);
    expect(db.rpcCalls.map((c) => c.fn)).toEqual(['r1_attach_assessment', 'r1_apply_status_effect']);
    expect(db.rpcCalls[0]!.args).toMatchObject({ p_recommendation: 'hold', p_valid: true });
  });
});

describe('routing: a round pinned to a structured bot goes down the structured path', () => {
  it('is scored by the structured scorer over the pinned version, never the role-play rubric', async () => {
    const world = structuredSession(standardSpec());
    const model = createFakeModel(world);
    await run(world, model.infer);
    expect(model.calls.length).toBeGreaterThanOrEqual(3);
    for (const call of model.calls) {
      expect(call.topicIds.length).toBeGreaterThan(0);
      expect(call.prompt).not.toContain('Learner (simulated by the AI; never evidence)');
      for (const metric of R1_METRICS) expect(call.prompt).not.toContain(metric.instruction);
    }
    const row = stored(world);
    expect(row).toMatchObject({ source: 'r1', schema_version: 2, scorecard_version_id: null, score_scale_max: 5 });
    expect(row.raw.r1.structured).toMatchObject({ schema: 1, bot_id: BOT_ID, bot_version_id: VERSION_ID });
    expect(row.raw.r1.verdict_policy).toBe('always_acts');
    expect(typeof row.raw.r1.agreement?.runs_agree).toBe('boolean');
    // One entry per scored topic (6.6).
    for (const id of [ID.chk, ID.c1, ID.c2, ID.c3, ID.cr]) expect(metricOf(row, id), id).toBeDefined();
  });

  it('is scored on the structured path with both structured switches off', async () => {
    process.env.R1_STRUCTURED_INTERVIEWS = 'off';
    process.env.R1_STRUCTURED_BUILDER = 'off';
    const world = structuredSession(standardSpec());
    const model = createFakeModel(world);
    await run(world, model.infer);
    expect(stored(world).raw.r1.structured?.schema).toBe(1);
  });
});

// ── Verdict inputs ─────────────────────────────────────────────────────────────────────────────

describe('verdict inputs reach applyScorecard as the S2 contract requires', () => {
  it('gate.must_have_topic_ids lists EVERY must-have of the pinned script, reached or not, in the ledger or not', async () => {
    const script = scriptWith({
      checks: [mustHave('chk1'), mustHave('chk2'), mustHave('chk3')],
      sections: [{ name: 'sec1', topics: [comp('c1'), comp('c2')] }],
    });
    const world = structuredSession({
      script,
      scorecard: scorecardFor([comp('c1').id, comp('c2').id]),
      plans: {
        [mustHave('chk2').id]: { status: 'not_reached' },
        [mustHave('chk3').id]: { omitFromLedger: true },
      },
    });
    await run(world, createFakeModel(world).infer);
    const [, , , gate] = lastApply();
    expect([...(gate.must_have_topic_ids as string[])].sort()).toEqual([mustHave('chk1').id, mustHave('chk2').id, mustHave('chk3').id].sort());
  });

  it('passes the ledger with rated_part_reached', async () => {
    const world = structuredSession(standardSpec());
    await run(world, createFakeModel(world).infer);
    const [, ledger] = lastApply();
    expect(ledger.rated_part_reached).toBe(true);
    expect(Array.isArray(ledger.topics)).toBe(true);
  });

  it('applies the PINNED version scorecard, never the bot draft (the draft sets Select at 95)', async () => {
    const world = structuredSession(standardSpec());
    await run(world, createFakeModel(world).infer);
    const [, , scorecard] = lastApply();
    expect(scorecard).toEqual(world.scorecard);
    // Every rated topic at level 4: overall 75, Select at the version's 65 (the draft would say Borderline).
    const row = stored(world);
    expect(row.overall_score).toBe(75);
    expect(row.recommendation).toBe('advance');
  });

  it('rates only the pinned script: a topic present only in the draft is never in a prompt', async () => {
    const spec = standardSpec();
    const draftScript = JSON.parse(JSON.stringify(spec.script));
    draftScript.core.sections[0].topics.push(comp('draftonly'));
    const world = structuredSession({ ...spec, draftScript });
    const model = createFakeModel(world);
    await run(world, model.infer);
    for (const call of model.calls) expect(call.prompt).not.toContain(comp('draftonly').id);
  });

  it('a must-have is "not met, confirmed" when every run says not met and a quote validates: Reject', async () => {
    const world = structuredSession(standardSpec());
    const model = createFakeModel(world, (id) => (id === ID.chk ? { criteria: 'not_met' } : {}));
    await run(world, model.infer);
    const [, , , gate] = lastApply();
    const check = (gate.checks as Row[]).find((c) => c.topic_id === ID.chk);
    expect(check).toMatchObject({ result: 'not_met', confirmed: true });
    expect(stored(world).recommendation).toBe('reject');
  });

  it('a must-have the runs split on (not met, not met, met) is unclear, never a Reject: at most Borderline', async () => {
    const world = structuredSession(standardSpec());
    const model = createFakeModel(world, (id, call) => (id === ID.chk ? { criteria: call === 2 ? 'met' : 'not_met' } : {}));
    await run(world, model.infer);
    const [, , , gate] = lastApply();
    const check = (gate.checks as Row[]).find((c) => c.topic_id === ID.chk);
    expect(check?.result === 'not_met' && check?.confirmed === true).toBe(false);
    expect(stored(world).recommendation).toBe('hold');
  });

  it('a unanimous must-have "not met" with no quote that validates is unclear, never a Reject', async () => {
    const world = structuredSession(standardSpec());
    // Every run cites Lexy's own question (a bot turn): no candidate quote validates.
    const ask = () => world.topicTurns.get(ID.chk)!.ask;
    const model = createFakeModel(world, (id) => (id === ID.chk
      ? { criteria: 'not_met', evidence: [`T${ask()}: Are you able to meet check`] } : {}));
    // The design leaves open whether a run whose quote never validates is a failed run (the job then
    // fails and is retried) or a good run without evidence; either way it is never a Reject.
    await run(world, model.infer).catch(() => null);
    if (applySpy.mock.calls.length > 0) {
      const [, , , gate] = lastApply();
      const check = (gate.checks as Row[]).find((c) => c.topic_id === ID.chk);
      expect(check?.result === 'not_met' && check?.confirmed === true).toBe(false);
    }
    for (const row of world.tables.assessments ?? []) expect(row.recommendation).not.toBe('reject');
    expect(verdictCalls(world).map((c) => c.p_recommendation)).not.toContain('reject');
  });

  it('a criteria topic set to Reject rejects only when every run says not met with a valid quote', async () => {
    const unanimous = structuredSession(standardSpec());
    await run(unanimous, createFakeModel(unanimous, (id) => (id === ID.cr ? { criteria: 'not_met' } : {})).infer);
    const [levels] = lastApply();
    expect((levels as Row[]).find((l) => l.topic_id === ID.cr)).toMatchObject({ criteria: 'not_met', confirmed: true });
    expect(stored(unanimous).recommendation).toBe('reject');

    applySpy.mockClear();
    const split = structuredSession(standardSpec());
    await run(split, createFakeModel(split, (id, call) => (id === ID.cr ? { criteria: call === 1 ? 'met' : 'not_met' } : {})).infer);
    const [splitLevels] = lastApply();
    const entry = (splitLevels as Row[]).find((l) => l.topic_id === ID.cr);
    expect(entry?.criteria === 'not_met' && entry?.confirmed === true).toBe(false);
    expect(stored(split).recommendation).toBe('advance');
  });

  it('a live gate fail the review cannot confirm gives Borderline (never Reject from the live decision alone)', async () => {
    const spec = standardSpec({
      ledger: { gate: { status: 'failed', failed_topic_id: ID.chk, confirmed: true, heard: 'no I cannot' } },
      endReason: 'gate_failed',
    });
    spec.plans = {
      [ID.chk]: { liveGate: 'fail' },
      [ID.c1]: { status: 'skipped_gate' }, [ID.c2]: { status: 'skipped_gate' },
      [ID.c3]: { status: 'skipped_gate' }, [ID.cr]: { status: 'skipped_gate' },
    };
    const world = structuredSession(spec);
    await run(world, createFakeModel(world, (id, call) => (id === ID.chk ? { criteria: call === 0 ? 'met' : 'not_met' } : {})).infer);
    expect(stored(world).recommendation).toBe('hold');
    expect(verdictCalls(world).map((c) => c.p_recommendation)).toEqual(['hold']);
  });

  it('a live gate fail the review confirms (all runs, valid quote) gives Reject', async () => {
    const spec = standardSpec({
      ledger: { gate: { status: 'failed', failed_topic_id: ID.chk, confirmed: true, heard: 'no I cannot' } },
      endReason: 'gate_failed',
    });
    spec.plans = {
      [ID.chk]: { liveGate: 'fail' },
      [ID.c1]: { status: 'skipped_gate' }, [ID.c2]: { status: 'skipped_gate' },
      [ID.c3]: { status: 'skipped_gate' }, [ID.cr]: { status: 'skipped_gate' },
    };
    const world = structuredSession(spec);
    await run(world, createFakeModel(world, (id) => (id === ID.chk ? { criteria: 'not_met' } : {})).infer);
    expect(stored(world).recommendation).toBe('reject');
  });
});

// ── Always a result ────────────────────────────────────────────────────────────────────────────

describe('always a result: every outcome of applyScorecard is stored and shown', () => {
  it('a verdict is stored with its overall, reasons and coverage, and shown as a verdict', async () => {
    const world = structuredSession(standardSpec());
    await run(world, createFakeModel(world).infer);
    const row = stored(world);
    expect(row.recommendation).toBe('advance');
    expect(row.overall_score).toBe(75);
    expect(row.weighted_score_5).toBe(4);
    expect(row.scoring_status).toBe('complete');
    expect(Array.isArray(row.raw.r1.structured.reasons)).toBe(true);
    expect(row.raw.r1.structured.coverage).toBeDefined();
    const shown = r1ShownVerdictOfRow(row, true);
    expect(shown).toMatchObject({ state: 'verdict', recommendation: 'advance', overall: 75 });
  });

  it('Borderline with no overall ("Not enough rated answers") is stored, decides and is shown as Borderline', async () => {
    const world = structuredSession(standardSpec({
      plans: { [ID.c1]: { status: 'declined' }, [ID.c2]: { status: 'declined' }, [ID.c3]: { status: 'declined' } },
    }));
    await run(world, createFakeModel(world, (id) => (id === ID.c1 || id === ID.c2 || id === ID.c3 ? { level: null, evidence: [] } : {})).infer);
    const row = stored(world);
    expect(row.recommendation).toBe('hold');
    expect(row.overall_score).toBeNull();
    expect(JSON.stringify(row.raw.r1.structured.reasons)).toContain('Not enough rated answers');
    expect(attachCall(world)).toMatchObject({ p_recommendation: 'hold', p_overall: null, p_valid: true });
    expect(verdictCalls(world).map((c) => c.p_recommendation)).toEqual(['hold']);
    expect(r1ShownVerdictOfRow(row, true)).toMatchObject({ state: 'verdict', recommendation: 'hold', overall: null });
  });

  it('a scorecard that cannot be applied (no_result) is stored with no verdict and no status change', async () => {
    const spec = standardSpec();
    const world = structuredSession(spec);
    // A corrupt stored scorecard (Select at 200): applyScorecard answers no_result / scorecard_invalid.
    world.tables.r1_bot_versions![0]!.scorecard = { ...spec.scorecard, select_min: 200 };
    await run(world, createFakeModel(world).infer);
    const row = stored(world);
    expect(row.recommendation).toBeNull();
    expect(row.overall_score).toBeNull();
    expect(JSON.stringify(row.raw)).toContain('scorecard_invalid');
    expect(verdictCalls(world)).toEqual([]);
    expect(attachCall(world).p_valid).toBe(false);
    expect(r1ShownVerdictOfRow(row, true).state).not.toBe('verdict');
  });

  it('the cut-short floor (1 of 6 rated topics answered after a dropped call): no model call, no verdict, no status change', async () => {
    const topics = ['k1', 'k2', 'k3', 'k4', 'k5', 'k6'].map((n) => comp(n));
    const world = structuredSession({
      script: scriptWith({ sections: [{ name: 'sec1', topics }] }),
      scorecard: scorecardFor(topics.map((t) => t.id)),
      plans: Object.fromEntries(topics.slice(1).map((t) => [t.id, { status: 'not_reached' as const }])),
      endReason: 'candidate_left',
    });
    const model = createFakeModel(world);
    await run(world, model.infer);
    expect(model.calls).toHaveLength(0);
    const row = stored(world);
    expect(row.raw.r1.outcome).toBe('too_little_interview');
    expect(row.recommendation).toBeNull();
    expect(row.overall_score).toBeNull();
    expect(verdictCalls(world)).toEqual([]);
    expect(attachCall(world)).toMatchObject({ p_valid: false, p_overall: null });
    expect(r1ShownVerdictOfRow(row, true).state).toBe('cut_short');
  });

  it('a candidate who asked to stop with 2 of 6 answered is cut short the same way', async () => {
    const topics = ['k1', 'k2', 'k3', 'k4', 'k5', 'k6'].map((n) => comp(n));
    const world = structuredSession({
      script: scriptWith({ sections: [{ name: 'sec1', topics }] }),
      scorecard: scorecardFor(topics.map((t) => t.id)),
      plans: Object.fromEntries(topics.slice(2).map((t) => [t.id, { status: 'ended_early' as const, answers: [] }])),
      endReason: 'candidate_end',
    });
    const model = createFakeModel(world);
    await run(world, model.infer);
    expect(model.calls).toHaveLength(0);
    expect(stored(world).raw.r1.outcome).toBe('too_little_interview');
    expect(verdictCalls(world)).toEqual([]);
  });

  it('3 of 6 answered after a dropped call is enough: it is scored and decides', async () => {
    const topics = ['k1', 'k2', 'k3', 'k4', 'k5', 'k6'].map((n) => comp(n));
    const world = structuredSession({
      script: scriptWith({ sections: [{ name: 'sec1', topics }] }),
      scorecard: scorecardFor(topics.map((t) => t.id)),
      plans: Object.fromEntries(topics.slice(3).map((t) => [t.id, { status: 'not_reached' as const }])),
      endReason: 'candidate_left',
    });
    const model = createFakeModel(world);
    await run(world, model.infer);
    expect(model.calls.length).toBeGreaterThan(0);
    expect(stored(world).recommendation).not.toBeNull();
    expect(attachCall(world).p_valid).toBe(true);
  });

  it('the rated part never reached (left during the introduction): too_little_interview, no model call', async () => {
    const world = structuredSession(standardSpec({
      ledger: { rated_part_reached: false },
      plans: Object.fromEntries([ID.chk, ID.c1, ID.c2, ID.c3, ID.cr].map((id) => [id, { status: 'not_reached' as const }])),
      endReason: 'candidate_left',
    }));
    const model = createFakeModel(world);
    await run(world, model.infer);
    expect(model.calls).toHaveLength(0);
    expect(stored(world).raw.r1.outcome).toBe('too_little_interview');
    expect(verdictCalls(world)).toEqual([]);
  });

  it('no candidate speech follows the mock call: the no_candidate_speech placeholder, no model call', async () => {
    const world = structuredSession(standardSpec({ silentCandidate: true }));
    const model = createFakeModel(world);
    await run(world, model.infer);
    expect(model.calls).toHaveLength(0);
    const row = stored(world);
    expect(row.raw.r1.outcome).toBe('no_candidate_speech');
    expect(row.recommendation).toBeNull();
    expect(verdictCalls(world)).toEqual([]);
  });
});

describe('always a result: failures', () => {
  const eight = ['e1', 'e2', 'e3', 'e4', 'e5', 'e6', 'e7', 'e8'].map((n) => comp(n, 'deep_dive'));
  const eightSpec = (): SessionSpec => ({
    script: scriptWith({ sections: [{ name: 'sec1', topics: eight }] }),
    scorecard: scorecardFor(eight.map((t) => t.id)),
  });
  const lastFour = new Set(eight.slice(4).map((t) => t.id));
  const failLastPart: Behaviour = (id) => (lastFour.has(id) ? 'throw' : {});

  it('a part that fails after its retry fails the whole job: it throws, nothing is stored, nothing is settled', async () => {
    const world = structuredSession(eightSpec());
    const model = createFakeModel(world, failLastPart);
    await expect(run(world, model.infer)).rejects.toThrow();
    expect(world.tables.assessments).toEqual([]);
    expect(world.db.rpcCalls).toEqual([]);
    // At most 4 calls per run (call, repair, one retry of each) and 3 runs per part.
    const failingCalls = model.calls.filter((c) => c.topicIds.some((id) => lastFour.has(id)));
    expect(failingCalls.length).toBeGreaterThanOrEqual(2);
    expect(failingCalls.length).toBeLessThanOrEqual(12);
  });

  it('the queue retry rescoring a failed job scores every part again (nothing partial was kept)', async () => {
    const world = structuredSession(eightSpec());
    await expect(run(world, createFakeModel(world, failLastPart).infer)).rejects.toThrow();
    const retry = createFakeModel(world);
    await run(world, retry.infer);
    const scored = new Set(retry.calls.flatMap((c) => c.topicIds));
    for (const t of eight) expect(scored.has(t.id), t.id).toBe(true);
    expect(retry.calls).toHaveLength(6);
    expect(world.tables.assessments).toHaveLength(1);
  });

  it('the final attempt of a failing job writes the scoring_failed placeholder: no verdict, no status change', async () => {
    const world = structuredSession(eightSpec());
    await expect(run(world, createFakeModel(world, failLastPart).infer, { finalAttempt: true })).rejects.toThrow();
    const row = stored(world);
    expect(row.raw.r1.outcome).toBe('scoring_failed');
    expect(row.recommendation).toBeNull();
    expect(row.overall_score).toBeNull();
    expect(verdictCalls(world)).toEqual([]);
  });

  it('a retried job after a settlement failure adopts the stored row: no second model call, decides', async () => {
    let attachFails = 1;
    const world = structuredSession(standardSpec(), (fn) => {
      if (fn === 'r1_attach_assessment' && attachFails > 0) {
        attachFails -= 1;
        return { error: { message: 'boom' } };
      }
      return fn === 'r1_apply_status_effect' ? { data: { status: 'ok', status_write: 'flag_off' } } : { data: { status: 'ok' } };
    });
    const first = createFakeModel(world);
    await expect(run(world, first.infer)).rejects.toThrow();
    expect(world.tables.assessments).toHaveLength(1);
    const firstCalls = first.calls.length;
    expect(firstCalls).toBeGreaterThan(0);

    const second = createFakeModel(world);
    world.db.rpcCalls.length = 0;
    const result = await run(world, second.infer);
    expect(second.calls).toHaveLength(0);
    expect(world.tables.assessments).toHaveLength(1);
    expect(result).toMatchObject({ reused: true, decides: true, recommendation: 'advance' });
    expect(attachCall(world)).toMatchObject({ p_recommendation: 'advance', p_valid: true, p_overall: 75 });
    expect(verdictCalls(world).map((c) => c.p_recommendation)).toEqual(['advance']);
  });
});

// ── Automatic status ───────────────────────────────────────────────────────────────────────────

describe('automatic status follows the verdict exactly as for the mock call', () => {
  it('a verdict is attached (decides) and then applied, in that order, with the same arguments the mock call uses', async () => {
    const world = structuredSession(standardSpec());
    const result = await run(world, createFakeModel(world).infer);
    expect(world.db.rpcCalls.map((c) => c.fn)).toEqual(['r1_attach_assessment', 'r1_apply_status_effect']);
    const assessmentId = stored(world).id;
    expect(world.db.rpcCalls[0]!.args).toMatchObject({
      p_round_id: ROUND_ID, p_session_id: SESSION_ID, p_assessment_id: assessmentId,
      p_recommendation: 'advance', p_overall: 75, p_valid: true, p_now: NOW.toISOString(),
    });
    expect(world.db.rpcCalls[1]!.args).toMatchObject({ p_round_id: ROUND_ID, p_assessment_id: assessmentId, p_recommendation: 'advance' });
    expect(result).toMatchObject({ recommendation: 'advance', decides: true, reused: false });
  });

  it('a Reject from the review acts (the pending reject path), like a role-play Reject', async () => {
    const world = structuredSession(standardSpec(), (fn) => (fn === 'r1_apply_status_effect'
      ? { data: { status: 'ok', status_write: 'pending_reject' } } : { data: { status: 'ok' } }));
    const result = await run(world, createFakeModel(world, (id) => (id === ID.chk ? { criteria: 'not_met' } : {})).infer);
    expect(result).toMatchObject({ recommendation: 'reject', decides: true, statusWrite: 'pending_reject' });
    expect(verdictCalls(world).map((c) => c.p_recommendation)).toEqual(['reject']);
  });

  it('no verdict outcome ever reaches the status effect with a verdict', async () => {
    const outcomes: StructuredWorld[] = [];
    const silent = structuredSession(standardSpec({ silentCandidate: true }));
    await run(silent, createFakeModel(silent).infer);
    outcomes.push(silent);
    const topics = ['k1', 'k2', 'k3', 'k4'].map((n) => comp(n));
    const cut = structuredSession({
      script: scriptWith({ sections: [{ name: 'sec1', topics }] }),
      scorecard: scorecardFor(topics.map((t) => t.id)),
      plans: Object.fromEntries(topics.slice(1).map((t) => [t.id, { status: 'not_reached' as const }])),
    });
    await run(cut, createFakeModel(cut).infer);
    outcomes.push(cut);
    for (const world of outcomes) {
      expect(verdictCalls(world)).toEqual([]);
      expect(stored(world).recommendation).toBeNull();
      const attach = world.db.rpcCalls.find((c) => c.fn === 'r1_attach_assessment');
      if (attach) expect(attach.args.p_valid).toBe(false);
    }
  });

  it('defaultEvidence is a candidate quote in the topic span (fixture self-check)', () => {
    const world = structuredSession(standardSpec());
    const [ref] = defaultEvidence(world, ID.c1);
    const turn = Number(/^T(\d+):/.exec(ref!)![1]);
    const row = world.turns.find((t) => t.turn_index === turn)!;
    expect(row.speaker).toBe('candidate');
    expect(row.phase).toBe('core');
  });
});
