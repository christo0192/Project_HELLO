/**
 * Slice S7 (structured Lexy bots): the turns a topic is rated from (lib/r1/structured/transcript.ts
 * `topicSpan`), after the end-to-end simulation found a silent candidate coming out Select: an
 * unanswered topic was rated from the other topics' answers through the whole-phase fallback.
 *
 * Coordinator ruling (2026-12-23):
 *  - a ledger topic with status unanswered / ended_early / skipped / declined and no first turn has an
 *    EMPTY span: no level, no evidence, never sent to the model, counted as not covered;
 *  - only a topic MISSING from the ledger (or no ledger) uses the whole-phase fallback, and that makes
 *    the ledger not usable, so the R4 cap applies (Select or Reject becomes Borderline, `ledger_missing`;
 *    a Reject from a confirmed must-have fail stands; cut short stays without a verdict);
 *  - a topic with a first turn and no last turn ends just before the next topic's first turn, or at the
 *    end of its phase, never beyond;
 *  - a quote from another topic's span never validates a level;
 *  - an unanswered must-have is never confirmed from other turns;
 *  - the three simulation sessions (ai-silent-s1, support-rambler-s1, ai-rambler-s1) never come out
 *    Select, and the unanswered topics carry no level.
 */
import { appendFileSync, readFileSync } from 'node:fs';
import { describe, expect, it, vi } from 'vitest';
import { runR1Assessment } from '../services/r1-assessment.js';
import { baseTables } from './support/r1-fake-db.js';
import {
  CANDIDATE_ID, NOW, ROLE_ID, ROUND_ID, SESSION_ID,
  comp, createFakeModel, createStructuredDb, defaultEvidence, metricOf, mustHave, noSleep, quoteOf, scorecardFor, scriptWith,
  structuredRoundRow, structuredSession,
  type LedgerTopicJson, type Row, type SessionSpec, type StructuredWorld, type Tables, type TopicStatus,
} from './support/r1-structured-scoring-world.js';

// ─────────────────────────────────────────────────────────────────────────────────────────────────
// ASSUMPTIONS (as in the other S7 files): `runR1Assessment(sessionId, {client, infer, now, sleep})`;
// the model answers `{ topics: [{topic_id, level, criteria, evidence, rationale}] }`; a part's prompt
// names the ids of exactly its topics; `metric_results` (`metricKey` = topic id) carries `level` and
// `evidence`; `raw.r1.structured.coverage.scored` counts the rated topics with a value; the R4 reason
// code is `ledger_missing` in `raw.r1.structured.reasons`.
// ─────────────────────────────────────────────────────────────────────────────────────────────────

function run(world: { db: { client: unknown } }, infer: (p: string) => Promise<unknown>) {
  return runR1Assessment(SESSION_ID, {
    client: world.db.client, infer, now: () => NOW, sleep: noSleep,
  } as Parameters<typeof runR1Assessment>[1]);
}

function storedRow(tables: Tables): Row {
  expect(tables.assessments).toHaveLength(1);
  return tables.assessments![0]!;
}

const verdictEffects = (world: StructuredWorld) => world.db.rpcCalls
  .filter((c) => c.fn === 'r1_apply_status_effect' && c.args.p_recommendation !== 'human_review')
  .map((c) => c.args.p_recommendation as string);

const ledgerTopic = (world: StructuredWorld, id: string): LedgerTopicJson =>
  world.ledger!.topics.find((t) => t.topic_id === id)!;

/** The worker wrote no turn span for the topic (first and last turn null). */
function noSpan(world: StructuredWorld, id: string): void {
  const t = ledgerTopic(world, id);
  t.first_turn = null;
  t.last_turn = null;
}

const reasonsOf = (row: Row) => JSON.stringify(row.raw?.r1?.structured?.reasons ?? null);

const four = ['sp1', 'sp2', 'sp3', 'sp4'].map((n) => comp(n));
const ids = four.map((t) => t.id);

/**
 * A model that rates every topic it is shown 5: with the topic's own first answer when it has one, else
 * with a quote BORROWED from the first rated topic (the simulation's failure).
 */
function generousBorrower(world: StructuredWorld) {
  return createFakeModel(world, (id) => {
    const own = defaultEvidence(world, id);
    return { level: 5, evidence: own.length > 0 ? own : defaultEvidence(world, ids[0]!) };
  });
}

describe('a ledger topic with no first turn has an EMPTY span', () => {
  const statuses: TopicStatus[] = ['unanswered', 'ended_early', 'skipped_time', 'skipped_gate', 'declined'];

  it.each(statuses)('status %s: no level, no evidence, never in a prompt, counted as not covered', async (status) => {
    const world = structuredSession({
      script: scriptWith({ sections: [{ name: 's', topics: four }] }),
      scorecard: scorecardFor(ids),
      plans: { [ids[2]!]: { status, answers: [] }, [ids[3]!]: { status, answers: [] } },
    });
    noSpan(world, ids[2]!);
    noSpan(world, ids[3]!);
    const model = generousBorrower(world);
    await run(world, model.infer);
    const row = storedRow(world.tables);
    for (const id of [ids[2]!, ids[3]!]) {
      expect(metricOf(row, id)?.level ?? null, id).toBeNull();
      expect(metricOf(row, id)?.evidence ?? [], id).toEqual([]);
      for (const call of model.calls) expect(call.prompt, id).not.toContain(id);
    }
    expect(row.raw.r1.structured.coverage.scored).toBe(2);
    expect(row.recommendation).not.toBe('advance');
  });

  it('an unanswered topic is never rated from the other topics\' answers (the silent-candidate Select)', async () => {
    const world = structuredSession({
      script: scriptWith({ sections: [{ name: 's', topics: four }] }),
      scorecard: scorecardFor(ids),
      plans: { [ids[2]!]: { status: 'unanswered', answers: [] }, [ids[3]!]: { status: 'unanswered', answers: [] } },
    });
    noSpan(world, ids[2]!);
    noSpan(world, ids[3]!);
    await run(world, generousBorrower(world).infer);
    const row = storedRow(world.tables);
    expect(row.recommendation).not.toBe('advance');
    expect(verdictEffects(world)).not.toContain('advance');
  });
});

describe('only a topic MISSING from the ledger uses the whole-phase fallback, and then the ledger is not usable (R4)', () => {
  const three = ['mf1', 'mf2', 'mf3'].map((n) => comp(n));
  const tids = three.map((t) => t.id);
  const missingSpec = (over: Partial<SessionSpec> = {}): SessionSpec => ({
    script: scriptWith({ sections: [{ name: 's', topics: three }] }),
    scorecard: scorecardFor(tids),
    plans: { [tids[2]!]: { omitFromLedger: true } },
    ...over,
  });

  it('a Select becomes Borderline with ledger_missing', async () => {
    const world = structuredSession(missingSpec());
    await run(world, createFakeModel(world, () => ({ level: 5 })).infer);
    const row = storedRow(world.tables);
    expect(row.recommendation).toBe('hold');
    expect(reasonsOf(row)).toContain('ledger_missing');
    expect(verdictEffects(world)).not.toContain('advance');
  });

  it('a Reject from the score becomes Borderline with ledger_missing', async () => {
    const world = structuredSession(missingSpec());
    await run(world, createFakeModel(world, () => ({ level: 1 })).infer);
    const row = storedRow(world.tables);
    expect(row.recommendation).toBe('hold');
    expect(reasonsOf(row)).toContain('ledger_missing');
    expect(verdictEffects(world)).not.toContain('reject');
  });

  it('a Reject from a must-have confirmed not met with a valid quote stands', async () => {
    const check = mustHave('mfchk');
    const world = structuredSession(missingSpec({
      script: scriptWith({ checks: [check], sections: [{ name: 's', topics: three }] }),
      plans: { [tids[2]!]: { omitFromLedger: true }, [check.id]: { answers: ['I would need a work visa and sponsorship to work in India.'] } },
    }));
    const turn = world.topicTurns.get(check.id)!.answers[0]!;
    await run(world, createFakeModel(world, (id) => (id === check.id
      ? { criteria: 'not_met', evidence: [`T${turn}: I would need a work visa and sponsorship`] } : { level: 4 })).infer);
    expect(storedRow(world.tables).recommendation).toBe('reject');
  });

  it('cut short stays without a verdict', async () => {
    const six = ['mc1', 'mc2', 'mc3', 'mc4', 'mc5', 'mc6'].map((n) => comp(n));
    const world = structuredSession({
      script: scriptWith({ sections: [{ name: 's', topics: six }] }),
      scorecard: scorecardFor(six.map((t) => t.id)),
      plans: {
        ...Object.fromEntries(six.slice(1, 5).map((t) => [t.id, { status: 'not_reached' as const }])),
        [six[5]!.id]: { omitFromLedger: true, status: 'not_reached' },
      },
      endReason: 'candidate_left',
    });
    await run(world, createFakeModel(world).infer);
    const row = storedRow(world.tables);
    expect(row.raw.r1.outcome).toBe('too_little_interview');
    expect(row.recommendation).toBeNull();
    expect(verdictEffects(world)).toEqual([]);
  });
});

describe('a topic with a first turn and no last turn', () => {
  const three = ['ol1', 'ol2', 'ol3'].map((n) => comp(n));
  const tids = three.map((t) => t.id);
  function openEnded(openId: string): StructuredWorld {
    const world = structuredSession({
      script: scriptWith({ sections: [{ name: 's', topics: three }] }),
      scorecard: scorecardFor(tids),
      plans: Object.fromEntries(three.map((t) => [t.id, { answers: [`First answer on ${t.id.slice(2)}: I designed the indexing pipeline and measured recall.`,
        `Second answer on ${t.id.slice(2)}: we tuned chunk sizes and compared rerankers with the team.`], followUp: `And then, on ${t.id.slice(2)}?` }])),
    });
    ledgerTopic(world, openId).last_turn = null;
    return world;
  }
  const cite = (world: StructuredWorld, id: string, k: number) => {
    const span = world.topicTurns.get(id)!;
    return [`T${span.answers[k]}: ${quoteOf(span.answerTexts[k]!)}`];
  };

  it('keeps its own later turns (before the next topic\'s first turn)', async () => {
    const world = openEnded(tids[0]!);
    await run(world, createFakeModel(world, (id) => (id === tids[0] ? { level: 5, evidence: cite(world, tids[0]!, 1) } : {})).infer);
    expect(metricOf(storedRow(world.tables), tids[0]!)?.level).toBe(5);
  });

  it('ends just before the next topic\'s first turn: the next topic\'s answer never validates its level', async () => {
    const world = openEnded(tids[0]!);
    await run(world, createFakeModel(world, (id) => (id === tids[0] ? { level: 5, evidence: cite(world, tids[1]!, 0) } : {})).infer);
    expect(metricOf(storedRow(world.tables), tids[0]!)?.level ?? null).toBeNull();
  });

  it('the last topic ends at the end of its phase: a closing answer never validates its level', async () => {
    const world = openEnded(tids[2]!);
    const closing = world.turns.filter((t) => t.speaker === 'candidate' && t.phase === 'wrapup');
    expect(closing.length).toBeGreaterThan(0);
    const wrapQuote = [`T${closing[0]!.turn_index}: ${quoteOf(closing[0]!.text)}`];
    await run(world, createFakeModel(world, (id) => (id === tids[2] ? { level: 5, evidence: wrapQuote } : {})).infer);
    expect(metricOf(storedRow(world.tables), tids[2]!)?.level ?? null).toBeNull();
  });
});

describe('quotes from another topic and unanswered must-haves', () => {
  it('a quote from another topic\'s span never validates a level', async () => {
    const two = [comp('ot1'), comp('ot2')];
    const world = structuredSession({ script: scriptWith({ sections: [{ name: 's', topics: two }] }), scorecard: scorecardFor(two.map((t) => t.id)) });
    const borrowed = defaultEvidence(world, two[1]!.id);
    await run(world, createFakeModel(world, (id) => (id === two[0]!.id ? { level: 5, evidence: borrowed } : {})).infer);
    expect(metricOf(storedRow(world.tables), two[0]!.id)?.level ?? null).toBeNull();
  });

  it('an unanswered must-have is never confirmed from other turns: no Reject', async () => {
    const check = mustHave('unchk');
    const core = [comp('uc1'), comp('uc2')];
    const world = structuredSession({
      script: scriptWith({ checks: [check], sections: [{ name: 's', topics: core }] }),
      scorecard: scorecardFor(core.map((t) => t.id)),
      plans: {
        [check.id]: { status: 'unanswered', answers: [] },
        [core[0]!.id]: { answers: ['I would need a work visa and sponsorship to work in India, so that is a problem.'] },
      },
    });
    noSpan(world, check.id);
    const borrowedTurn = world.topicTurns.get(core[0]!.id)!.answers[0]!;
    await run(world, createFakeModel(world, (id) => (id === check.id
      ? { criteria: 'not_met', evidence: [`T${borrowedTurn}: I would need a work visa and sponsorship`] } : {})).infer);
    const row = storedRow(world.tables);
    expect(row.recommendation).not.toBe('reject');
    expect(verdictEffects(world)).not.toContain('reject');
    expect(metricOf(row, check.id)?.confirmed === true && metricOf(row, check.id)?.criteria === 'not_met').toBe(false);
  });
});

// ── End to end: the three simulation sessions ─────────────────────────────────────────────────

interface SimulationFixture {
  run_id: string;
  session_status: 'completed' | 'failed';
  candidate_name: string;
  ledger_final: boolean;
  version: Row & { id: string; bot_id: string; bot_name?: string };
  ledger: Row & { topics: Array<{ topic_id: string; status: string }> };
  rows: Row[];
  recorded_readings: Array<{ topic_id: string; level: number | null; criteria: string | null; evidence: Array<{ turn_index: number; quote: string }>; rationale: string }>;
}

function loadFixture(name: string): SimulationFixture {
  return JSON.parse(readFileSync(new URL(`./fixtures/r1-structured-simulation/${name}.json`, import.meta.url), 'utf8')) as SimulationFixture;
}

function simulationTables(fx: SimulationFixture): Tables {
  const tables = baseTables() as Tables;
  tables.call_sessions = [{
    id: SESSION_ID, candidate_id: CANDIDATE_ID, role_id: ROLE_ID, status: fx.session_status,
    terminal_reason: fx.session_status === 'failed' ? 'candidate_left' : 'conversation_complete',
    interview_round_id: ROUND_ID, mode: 'browser',
  }];
  tables.candidates = [{ id: CANDIDATE_ID, name: fx.candidate_name }];
  tables.interview_rounds = [{ ...structuredRoundRow('browser'), r1_bot_id: fx.version.bot_id, r1_bot_version_id: fx.version.id }];
  tables.interview_round_attempts = [{
    session_id: SESSION_ID, round_id: ROUND_ID, attempt_number: 1, counted: true,
    outcome: fx.session_status === 'failed' ? 'candidate_left' : 'complete', created_at: '2026-12-01T10:00:00Z',
  }];
  tables.interview_round_consents = [{ id: 'consent-1', round_id: ROUND_ID, withdrawn_at: null, consents: {}, proof: null }];
  tables.r1_bots = [{ id: fx.version.bot_id, name: fx.version.bot_name ?? fx.run_id, status: 'live', latest_version_id: fx.version.id }];
  tables.r1_bot_versions = [fx.version];
  tables.r1_structured_runs = [{ session_id: SESSION_ID, round_id: ROUND_ID, bot_version_id: fx.version.id, seq: 9, final: fx.ledger_final, ledger: fx.ledger }];
  tables.transcript_turns = fx.rows.map((row) => ({ ...row, session_id: SESSION_ID, is_gate: false }));
  tables.r1_admin_log = [];
  tables.r1_integrity_interventions = [];
  tables.r1_integrity_utterances = [];
  tables.assessments = [];
  return tables;
}

/** The model readings the simulation recorded, replayed for every topic a prompt names. */
function replayModel(fx: SimulationFixture) {
  const byId = new Map(fx.recorded_readings.map((r) => [r.topic_id, r]));
  const prompts: string[] = [];
  const infer = vi.fn(async (prompt: string) => {
    prompts.push(prompt);
    const named = [...new Set(prompt.match(/t_[a-z0-9]{10}/g) ?? [])].filter((id) => byId.has(id));
    return {
      topics: named.map((id) => {
        const r = byId.get(id)!;
        return {
          topic_id: id, level: r.level, criteria: r.criteria,
          evidence: r.evidence.map((e) => `T${e.turn_index}: ${e.quote}`), rationale: r.rationale,
        };
      }),
    };
  });
  return { infer, prompts };
}

describe('end to end: the three simulation sessions never come out Select', () => {
  const RUNS = ['ai-silent-s1', 'support-rambler-s1', 'ai-rambler-s1'] as const;

  it.each(RUNS)('%s: not Select, and every topic the ledger marks unanswered carries no level and is never sent', async (name) => {
    const fx = loadFixture(name);
    const tables = simulationTables(fx);
    const db = createStructuredDb(tables);
    const model = replayModel(fx);
    await run({ db }, model.infer);
    const row = storedRow(tables);
    const unanswered = fx.ledger.topics.filter((t) => t.status === 'unanswered').map((t) => t.topic_id);
    const rated = new Set((fx.version.scorecard.items as Array<{ topic_id: string; rated: boolean }>).filter((i) => i.rated).map((i) => i.topic_id));
    const levels = Object.fromEntries([...rated].map((id) => [id, metricOf(row, id)?.level ?? null]));
    // What each simulation session produces now: written to the file S7_SIMULATION_OUT names, when set.
    const out = process.env.S7_SIMULATION_OUT;
    if (out) appendFileSync(out, `[s7-simulation] ${name}: ${JSON.stringify({
      recommendation: row.recommendation, overall: row.overall_score, outcome: row.raw?.r1?.outcome,
      coverage: row.raw?.r1?.structured?.coverage, reasons: (row.raw?.r1?.structured?.reasons ?? []).map((r: Row) => r.code), levels,
    })}\n`);
    expect(row.recommendation).not.toBe('advance');
    expect(db.rpcCalls.filter((c) => c.fn === 'r1_apply_status_effect').map((c) => c.args.p_recommendation)).not.toContain('advance');
    for (const id of unanswered) {
      expect(metricOf(row, id)?.level ?? null, id).toBeNull();
      for (const prompt of model.prompts) expect(prompt, id).not.toContain(id);
    }
  });

  it('ai-silent-s1: the two unanswered topics (t_ai00000004, t_ai00000005) carry no level', async () => {
    const fx = loadFixture('ai-silent-s1');
    expect(fx.ledger.topics.filter((t) => t.status === 'unanswered').map((t) => t.topic_id)).toEqual(['t_ai00000004', 't_ai00000005']);
    const tables = simulationTables(fx);
    const db = createStructuredDb(tables);
    await run({ db }, replayModel(fx).infer);
    const row = storedRow(tables);
    expect(metricOf(row, 't_ai00000004')?.level ?? null).toBeNull();
    expect(metricOf(row, 't_ai00000005')?.level ?? null).toBeNull();
  });
});
