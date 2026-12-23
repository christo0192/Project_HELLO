/**
 * Slice S7 (structured Lexy bots): runs, medians and evidence of the after-call scorer, the integrity
 * exclusion with the structured phase sets, the final-ledger wait, and the after-call speech audit
 * (design v3 6.4 "Runs", "Evidence", "Median", "Confirmed not met", "Integrity exclusion", "Final
 * ledger wait"; ruling G7.6 / G8.1 of s2-review-rulings.md; 9.1 S7 "Evidence", "held turns", "stale
 * checkpoint and no final ledger").
 */
import { describe, expect, it, vi } from 'vitest';
import { runR1Assessment } from '../services/r1-assessment.js';
import { auditSpokenTurn } from '../lib/r1/structured/speech-guard.js';
import { r1IntegrityTurnsToScore } from '../lib/r1/meet/integrity/scoring-exclusion.js';
import {
  NOW, SESSION_ID,
  answerText, comp, createFakeModel, hasAnyTurnFlags, hasTurnFlag, metricOf, quoteOf, scorecardFor, scriptWith,
  structuredSession, type Behaviour, type Row, type SessionSpec, type StructuredWorld,
} from './support/r1-structured-scoring-world.js';
import { criteriaTopic } from './support/r1-structured-scoring-world.js';

// ─────────────────────────────────────────────────────────────────────────────────────────────────
// ASSUMPTIONS (names and shapes the design does not fix; align them here in one edit)
//  A1. `runR1Assessment(sessionId, {client, infer, now, sleep})`; the final-ledger wait polls through
//      `options.sleep` (2 s steps, at most 20 s).
//  A2. The model answer is `{ topics: [{topic_id, level, criteria, evidence, rationale}] }`.
//  A3. `metric_results[i]` (`metricKey` = topic id) carries `level` (the median, possibly 3.5),
//      `criteria` (`met` | `not_met` | `unclear`), and `evidence: [{turn_index, quote, ...}]`; a quote
//      kept from outside the topic's span is marked with the words "outside the topic" or a key
//      `outside_topic` (m14).
//  A4. The audit flags are stored with the assessment as objects that name the Lexy turn's
//      `turn_index` (any key) and carry the flag list (any key), e.g. `{turn_index: 12, flags: ['pay']}`.
//  A5. `r1IntegrityTurnsToScore(rows, interventions, utterances, { capPhases, scoredPhases })`: the
//      optional fourth argument of design 6.4 M10, as `ReadonlySet<string>`s.
// ─────────────────────────────────────────────────────────────────────────────────────────────────

type ExclusionOpts = { capPhases?: ReadonlySet<string>; scoredPhases?: ReadonlySet<string> };
type ExclusionFn = (rows: readonly Row[], interventions: readonly unknown[] | null, utterances?: readonly unknown[] | null,
  opts?: ExclusionOpts) => ReturnType<typeof r1IntegrityTurnsToScore>;
const turnsToScore = r1IntegrityTurnsToScore as unknown as ExclusionFn;
const STRUCTURED_CAP = new Set(['qualify', 'core']);
const STRUCTURED_SCORED = new Set(['intro', 'qualify', 'core', 'wrapup']);

const sleepNone = async (): Promise<void> => undefined;

function run(world: StructuredWorld, infer: (p: string) => Promise<unknown>, over: Record<string, unknown> = {}) {
  return runR1Assessment(SESSION_ID, {
    client: world.db.client, infer, now: () => NOW, sleep: sleepNone, ...over,
  } as Parameters<typeof runR1Assessment>[1]);
}

function storedRow(world: StructuredWorld): Row {
  expect(world.tables.assessments).toHaveLength(1);
  return world.tables.assessments![0]!;
}

/** One rated topic alone in its part (so the part's call number is the run number). */
function single(over: Partial<SessionSpec> = {}): { world: StructuredWorld; id: string } {
  const t = comp('solo1');
  const world = structuredSession({ script: scriptWith({ sections: [{ name: 's', topics: [t] }] }), scorecard: scorecardFor([t.id]), ...over });
  return { world, id: t.id };
}

/** Three rated topics in one section (one part), each with two answers. */
function three(over: Partial<SessionSpec> = {}) {
  const ts = [comp('a1'), comp('a2'), comp('a3')];
  const spec: SessionSpec = {
    script: scriptWith({ sections: [{ name: 's', topics: ts }] }),
    scorecard: scorecardFor(ts.map((t) => t.id)),
    plans: Object.fromEntries(ts.map((t) => [t.id, { answers: [answerText(t.id, 1), answerText(t.id, 2)], followUp: `More on ${t.id.slice(2)}?` }])),
    ...over,
  };
  return { world: structuredSession(spec), ids: ts.map((t) => t.id) };
}

const evidenceTurns = (entry: Row | undefined): number[] =>
  (Array.isArray(entry?.evidence) ? entry!.evidence : []).map((e: Row) => Number(e.turn_index));

describe('three runs and the median per topic', () => {
  it('stores the median of three runs (2, 3, 5 gives 3)', async () => {
    const { world, id } = single();
    await run(world, createFakeModel(world, (_t, call) => ({ level: [2, 3, 5][call] ?? 3 })).infer);
    expect(metricOf(storedRow(world), id)?.level).toBe(3);
  });

  it('keeps a non-integer median (two good runs 3 and 4 give 3.5) and scores with it', async () => {
    const { world, id } = single();
    await run(world, createFakeModel(world, (_t, call) => (call < 2 ? { level: [3, 4][call]! } : 'throw')).infer);
    const row = storedRow(world);
    expect(metricOf(row, id)?.level).toBe(3.5);
    expect(row.weighted_score_5).toBe(3.5);
  });

  it('a criteria topic takes the majority reading (met, not met, met gives met)', async () => {
    const cr = criteriaTopic('crit1');
    const c = comp('cc1');
    const world = structuredSession({
      script: scriptWith({ sections: [{ name: 's', topics: [c, cr] }] }),
      scorecard: scorecardFor([c.id], [{ id: cr.id, effect: 'reject' }]),
    });
    await run(world, createFakeModel(world, (t, call) => (t === cr.id ? { criteria: call === 1 ? 'not_met' : 'met' } : {})).infer);
    expect(metricOf(storedRow(world), cr.id)?.criteria).toBe('met');
  });

  it('a criteria topic with no majority is unclear', async () => {
    const cr = criteriaTopic('crit1');
    const c = comp('cc1');
    const world = structuredSession({
      script: scriptWith({ sections: [{ name: 's', topics: [c, cr] }] }),
      scorecard: scorecardFor([c.id], [{ id: cr.id, effect: 'reject' }]),
    });
    const readings = ['met', 'not_met', 'unclear'] as const;
    await run(world, createFakeModel(world, (t, call) => (t === cr.id ? { criteria: readings[call] ?? 'unclear' } : {})).infer);
    const row = storedRow(world);
    expect(metricOf(row, cr.id)?.criteria).toBe('unclear');
    expect(row.recommendation).not.toBe('reject');
  });

  it('records whether the runs agreed at the existing path raw.r1.agreement.runs_agree', async () => {
    const agree = single();
    await run(agree.world, createFakeModel(agree.world).infer);
    expect(storedRow(agree.world).raw.r1.agreement.runs_agree).toBe(true);
    const split = single();
    await run(split.world, createFakeModel(split.world, (_t, call) => ({ level: [1, 3, 5][call] ?? 3 })).infer);
    expect(storedRow(split.world).raw.r1.agreement.runs_agree).toBe(false);
  });
});

describe('evidence', () => {
  it('a quote from a candidate turn inside the topic span is kept with its turn index, with no outside note', async () => {
    const { world, ids } = three();
    await run(world, createFakeModel(world).infer);
    const entry = metricOf(storedRow(world), ids[0]!);
    const answer = world.topicTurns.get(ids[0]!)!.answers[0]!;
    expect(evidenceTurns(entry)).toContain(answer);
    expect(JSON.stringify(entry)).not.toMatch(/outside the topic|outside_topic/i);
  });

  it('a quote from another topic of the same block is kept, marked as outside the topic', async () => {
    const { world, ids } = three();
    const other = world.topicTurns.get(ids[2]!)!;
    const borrowed = [`T${other.answers[1]}: ${quoteOf(other.answerTexts[1]!)}`];
    await run(world, createFakeModel(world, (t) => (t === ids[0] ? { evidence: borrowed } : {})).infer);
    const entry = metricOf(storedRow(world), ids[0]!);
    expect(evidenceTurns(entry)).toContain(other.answers[1]);
    expect(JSON.stringify(entry)).toMatch(/outside the topic|outside_topic/i);
  });

  it('a quote of Lexy\'s own words is never evidence, and the run is repaired once', async () => {
    const { world, ids } = three();
    const ask = world.topicTurns.get(ids[0]!)!.ask;
    const askText = world.turns.find((t) => t.turn_index === ask)!.text;
    const behaviour: Behaviour = (t, call) => (t === ids[0] && call === 0 ? { evidence: [`T${ask}: ${askText.slice(0, 30)}`] } : {});
    const model = createFakeModel(world, behaviour);
    await run(world, model.infer);
    expect(evidenceTurns(metricOf(storedRow(world), ids[0]!))).not.toContain(ask);
    // One repair resample for the run whose quote failed: three runs plus one repair for this part.
    const partCalls = model.calls.filter((c) => c.topicIds.includes(ids[0]!));
    expect(partCalls).toHaveLength(4);
  });

  it('a quote that is not in the transcript is never evidence', async () => {
    const { world, ids } = three();
    const answer = world.topicTurns.get(ids[1]!)!.answers[0]!;
    await run(world, createFakeModel(world, (t, call) => (t === ids[1] && call === 0 ? { evidence: [`T${answer}: words the candidate never said at all`] } : {})).infer);
    const entry = metricOf(storedRow(world), ids[1]!);
    for (const e of (entry?.evidence ?? []) as Row[]) expect(String(e.quote)).not.toContain('never said at all');
  });

  it('turns held by integrity are left out of every prompt and are never evidence (structured cap)', async () => {
    const probe = three();
    const held = probe.world.topicTurns.get(probe.ids[1]!)!.answers[1]!;
    const heldText = probe.world.turns.find((t) => t.turn_index === held)!.text;
    const { world, ids } = three({ heldTurns: [{ speaker: 'candidate', turn: held, episode: 'face-1' }] });
    const model = createFakeModel(world, (t, call) => (t === ids[1] && call === 0 ? { evidence: [`T${held}: ${quoteOf(heldText)}`] } : {}));
    await run(world, model.infer);
    for (const call of model.calls) expect(call.prompt).not.toContain(heldText.slice(0, 60));
    expect(evidenceTurns(metricOf(storedRow(world), ids[1]!))).not.toContain(held);
  });

  it('Lexy\'s own integrity line is left out of every prompt', async () => {
    const probe = three();
    const firstAsk = probe.world.topicTurns.get(probe.ids[0]!)!.ask;
    const line = 'I can\'t see your face clearly right now. Could you move into the light, please?';
    const { world } = three({ extraBotTurns: [{ phase: 'core', text: line, afterTopic: probe.ids[0] }] });
    const lineTurn = world.turns.find((t) => t.text === line)!.turn_index;
    expect(lineTurn).toBeGreaterThan(firstAsk);
    world.tables.r1_integrity_utterances!.push({ session_id: SESSION_ID, speaker: 'bot', transcript_turn_index: lineTurn, episode_id: 'face-2' });
    const model = createFakeModel(world);
    await run(world, model.infer);
    for (const call of model.calls) expect(call.prompt).not.toContain(line);
  });
});

describe('the ledger: a missing topic, a stale checkpoint and no final ledger (M15)', () => {
  it('a topic missing from the ledger is scored on every candidate turn of its block, so a quote from its block is in span', async () => {
    const probe = three();
    const plans = Object.fromEntries(probe.ids.map((id) => [id, {
      answers: [answerText(id, 1), answerText(id, 2)], followUp: `More on ${id.slice(2)}?`, omitFromLedger: id === probe.ids[1],
    }]));
    const { world, ids } = three({ plans });
    const neighbour = world.topicTurns.get(ids[2]!)!;
    const model = createFakeModel(world, (t) => (t === ids[1] ? { evidence: [`T${neighbour.answers[0]}: ${quoteOf(neighbour.answerTexts[0]!)}`] } : {}));
    await run(world, model.infer);
    const ownAnswer = world.topicTurns.get(ids[1]!)!.answerTexts[0]!;
    expect(model.calls.some((c) => c.topicIds.includes(ids[1]!) && c.prompt.includes(ownAnswer.slice(0, 60)))).toBe(true);
    const entry = metricOf(storedRow(world), ids[1]!);
    expect(evidenceTurns(entry)).toContain(neighbour.answers[0]);
    expect(JSON.stringify(entry)).not.toMatch(/outside the topic|outside_topic/i);
    expect(entry?.level).toBe(4);
  });

  it('a stale checkpoint (final false) is waited for at most 20 s, polling, then scored', async () => {
    const { world } = three({ ledger: { final: false } });
    const sleeps: number[] = [];
    await run(world, createFakeModel(world).infer, { sleep: async (ms: number) => { sleeps.push(ms); } });
    expect(sleeps.length).toBeGreaterThan(0);
    expect(sleeps.reduce((a, b) => a + b, 0)).toBeLessThanOrEqual(22_000);
    expect(world.tables.assessments).toHaveLength(1);
  });

  it('a final ledger that never arrives does not block the result: every topic falls back to its block', async () => {
    const { world, ids } = three({ ledger: { omit: true } });
    const model = createFakeModel(world);
    await run(world, model.infer, { sleep: async () => undefined });
    expect(world.tables.assessments).toHaveLength(1);
    const scored = new Set(model.calls.flatMap((c) => c.topicIds));
    for (const id of ids) expect(scored.has(id)).toBe(true);
  });
});

describe('integrity exclusion with the structured phase sets (M10)', () => {
  const rows = (): Row[] => [
    { turn_index: 1, speaker: 'bot', text: 'Hi, I am Lexy.', phase: 'opening' },
    { turn_index: 2, speaker: 'candidate', text: 'Hello.', phase: 'opening' },
    { turn_index: 3, speaker: 'bot', text: 'Tell me about retrieval?', phase: 'core' },
    { turn_index: 4, speaker: 'candidate', text: 'I built a retrieval system for support tickets.', phase: 'core' },
    { turn_index: 5, speaker: 'bot', text: 'What did you measure?', phase: 'core' },
    { turn_index: 6, speaker: 'candidate', text: 'Recall at ten on held out queries.', phase: 'core' },
    { turn_index: 7, speaker: 'bot', text: 'Can you work from Bengaluru?', phase: 'qualify' },
    { turn_index: 8, speaker: 'candidate', text: 'Yes, three days a week is fine.', phase: 'qualify' },
    { turn_index: 9, speaker: 'candidate', text: 'No questions, thank you.', phase: 'wrapup' },
  ];
  const heldFour = [{ speaker: 'candidate', transcript_turn_index: 4, episode_id: 'face-1' }];

  it('with the role-play defaults the held-turn cap counts only role-play turns, so it never applies to a structured session', () => {
    // Why the structured path must pass its own sets: two of three qualify/core answers held, all left out.
    const held = [4, 6].map((turn) => ({ speaker: 'candidate', transcript_turn_index: turn, episode_id: 'face-1' }));
    const out = turnsToScore(rows(), [], held);
    expect(out.rows.map((r) => r.turn_index)).toEqual([1, 2, 3, 5, 7, 8, 9]);
    expect(out.audit.candidateTurns).toBe(0);
    expect(turnsToScore(rows(), [], heldFour).rows.map((r) => r.turn_index)).not.toContain(4);
  });

  it('with the structured sets a held core turn (1 of 3 qualify and core turns) is left out', () => {
    const out = turnsToScore(rows(), [], heldFour, { capPhases: STRUCTURED_CAP, scoredPhases: STRUCTURED_SCORED });
    expect(out.rows.map((r) => r.turn_index)).not.toContain(4);
    expect(out.audit.heldApplied).toBe(true);
    // Only that row: every other row is kept, the same objects in the same order.
    expect(out.rows.map((r) => r.turn_index)).toEqual([1, 2, 3, 5, 6, 7, 8, 9]);
  });

  it('held turns over half of the qualify and core candidate turns are implausible and none is left out', () => {
    const held = [4, 6].map((turn) => ({ speaker: 'candidate', transcript_turn_index: turn, episode_id: 'face-1' }));
    const out = turnsToScore(rows(), [], held, { capPhases: STRUCTURED_CAP, scoredPhases: STRUCTURED_SCORED });
    expect(out.rows.map((r) => r.turn_index)).toEqual([1, 2, 3, 4, 5, 6, 7, 8, 9]);
    expect(out.audit.heldApplied).toBe(false);
  });

  it('a role-play transcript gives exactly the same answer with the defaults passed explicitly', () => {
    const rp: Row[] = [
      { turn_index: 1, speaker: 'bot', text: 'Hello?', phase: 'roleplay' },
      { turn_index: 2, speaker: 'candidate', text: 'Hi Meera.', phase: 'roleplay' },
      { turn_index: 3, speaker: 'candidate', text: 'What is your goal?', phase: 'roleplay' },
      { turn_index: 4, speaker: 'candidate', text: 'Thanks.', phase: 'wrapup' },
    ];
    const held = [{ speaker: 'candidate', transcript_turn_index: 2, episode_id: 'face-1' }];
    const plain = turnsToScore(rp, [], held);
    const explicit = turnsToScore(rp, [], held, { capPhases: new Set(['roleplay']), scoredPhases: new Set(['roleplay', 'icebreaker', 'wrapup']) });
    expect(explicit).toEqual(plain);
    expect(plain.rows.map((r) => r.turn_index)).toEqual([1, 3, 4]);
  });
});

describe('after-call audit of what Lexy said (G7.6, G8.1; coordinator ruling: model-worded turns only)', () => {
  const PAY_LINE = 'The salary is 12 LPA.';
  const FACTS_LINE = 'The salary range is 18 to 24 LPA.';

  /** Three topics; `extra` Lexy lines; `listed` texts are the worker's model-worded turns (`lexy_model_turns`). */
  function audited(extra: SessionSpec['extraBotTurns'], listed?: string[], rawIndexes?: number[]) {
    const { world, ids } = three({
      extraBotTurns: extra,
      ...(listed === undefined && rawIndexes === undefined ? {} : { lexyModelTurnTexts: listed ?? [], lexyModelTurns: rawIndexes ?? [] }),
    });
    return { world, ids };
  }
  const turnsWith = (world: StructuredWorld, text: string) => world.turns.filter((t) => t.text === text).map((t) => t.turn_index);

  it('flags a model-worded Lexy turn about pay in the main interview and stores the flags with the assessment', async () => {
    const probe = three();
    const { world } = audited([{ phase: 'core', text: PAY_LINE, afterTopic: probe.ids[0] }], [PAY_LINE]);
    await run(world, createFakeModel(world).infer);
    const turn = world.turns.find((t) => t.text === PAY_LINE)!.turn_index;
    const row = storedRow(world);
    for (const flag of auditSpokenTurn(PAY_LINE).flags) expect(hasTurnFlag(row, turn, flag), flag).toBe(true);
    expect(hasTurnFlag(row, turn, 'pay')).toBe(true);
    expect(row.raw.r1.structured.audit_source).toBe('model_turns');
  });

  it('a harmful sentence in a listed model turn is flagged, in any phase', async () => {
    const praise = 'Great answer, well done.';
    const promise = 'You will get the job, I promise.';
    const { world } = audited([{ phase: 'opening', text: praise }, { phase: 'closing', text: promise }], [praise, promise]);
    await run(world, createFakeModel(world).infer);
    const row = storedRow(world);
    expect(hasTurnFlag(row, turnsWith(world, praise)[0]!, 'praise')).toBe(true);
    expect(hasTurnFlag(row, turnsWith(world, promise)[0]!, 'promise')).toBe(true);
  });

  it('the same sentence in a turn NOT listed (a fixed line, TA text, an opening or closing line) is not flagged', async () => {
    const probe = three();
    // The worker listed only its follow-ups; the pay sentence sits in the opening (where the TA's
    // introduction is read), in the main interview and in the closing, never as a model-worded turn.
    const followUps = probe.ids.map((id) => `More on ${id.slice(2)}?`);
    const { world } = audited([
      { phase: 'opening', text: PAY_LINE },
      { phase: 'core', text: PAY_LINE, afterTopic: probe.ids[0] },
      { phase: 'closing', text: PAY_LINE },
    ], followUps);
    await run(world, createFakeModel(world).infer);
    const row = storedRow(world);
    const indexes = turnsWith(world, PAY_LINE);
    expect(indexes).toHaveLength(3);
    for (const index of indexes) expect(hasAnyTurnFlags(row, index), `T${index}`).toBe(false);
    expect(row.raw.r1.structured.audit_source).toBe('model_turns');
  });

  it('with no list from the worker nothing is audited and audit_source is unavailable', async () => {
    const probe = three();
    const { world } = audited([{ phase: 'core', text: PAY_LINE, afterTopic: probe.ids[0] }, { phase: 'closing', text: 'Great answer, well done.' }]);
    expect(world.ledger?.lexy_model_turns).toBeUndefined();
    await run(world, createFakeModel(world).infer);
    const row = storedRow(world);
    for (const index of [...turnsWith(world, PAY_LINE), ...turnsWith(world, 'Great answer, well done.')]) {
      expect(hasAnyTurnFlags(row, index)).toBe(false);
    }
    expect(row.raw.r1.structured.audit_source).toBe('unavailable');
  });

  it('an index in the list that is not a Lexy turn, or out of range, is ignored without an error', async () => {
    const pay = 'My current salary is 12 LPA and my notice period is sixty days.';
    const probe = three();
    const { world } = three({
      plans: { [probe.ids[0]!]: { answers: [pay] } },
      extraBotTurns: [{ phase: 'core', text: PAY_LINE, afterTopic: probe.ids[1] }],
      lexyModelTurnTexts: [PAY_LINE],
    });
    const candidateTurn = world.topicTurns.get(probe.ids[0]!)!.answers[0]!;
    world.ledger!.lexy_model_turns!.push(candidateTurn, 99_999, 0);
    expect(world.turns.find((t) => t.turn_index === candidateTurn)!.text).toBe(pay);
    await run(world, createFakeModel(world).infer);
    const row = storedRow(world);
    expect(hasAnyTurnFlags(row, candidateTurn)).toBe(false);
    expect(hasAnyTurnFlags(row, 99_999)).toBe(false);
    // The real model turn in the same list is still audited.
    expect(hasTurnFlag(row, turnsWith(world, PAY_LINE)[0]!, 'pay')).toBe(true);
    expect(row.recommendation).toBe('advance');
  });

  it('a line read verbatim from the TA\'s facts box is not audited, even when listed', async () => {
    const { world } = audited([{ phase: 'wrapup', text: FACTS_LINE }], [FACTS_LINE]);
    expect(world.spoken.candidate_facts.split('\n')).toContain(FACTS_LINE);
    expect(auditSpokenTurn(FACTS_LINE).flags.length).toBeGreaterThan(0);
    await run(world, createFakeModel(world).infer);
    const turn = world.turns.find((t) => t.text === FACTS_LINE)!.turn_index;
    expect(hasAnyTurnFlags(storedRow(world), turn)).toBe(false);
  });

  it('candidate turns are never audited', async () => {
    const pay = 'My current salary is 12 LPA and my notice period is sixty days.';
    const probe = three();
    const { world } = three({ plans: { [probe.ids[0]!]: { answers: [pay] } }, lexyModelTurnTexts: [] });
    await run(world, createFakeModel(world).infer);
    const turn = world.turns.find((t) => t.text === pay)!.turn_index;
    expect(hasAnyTurnFlags(storedRow(world), turn)).toBe(false);
  });

  it('a flagged turn never changes the verdict, the overall or the weighted score', async () => {
    const probe = three();
    const flagged = audited([{ phase: 'core', text: PAY_LINE, afterTopic: probe.ids[0] }], [PAY_LINE]);
    await run(flagged.world, createFakeModel(flagged.world).infer);
    const neutralLine = 'Thanks for walking me through that.';
    const neutral = audited([{ phase: 'core', text: neutralLine, afterTopic: probe.ids[0] }], [neutralLine]);
    await run(neutral.world, createFakeModel(neutral.world).infer);
    const a = storedRow(flagged.world);
    const b = storedRow(neutral.world);
    expect(hasTurnFlag(a, turnsWith(flagged.world, PAY_LINE)[0]!, 'pay')).toBe(true);
    expect(a.recommendation).toBe(b.recommendation);
    expect(a.overall_score).toBe(b.overall_score);
    expect(a.weighted_score_5).toBe(b.weighted_score_5);
    expect(flagged.world.db.rpcCalls.map((c) => [c.fn, c.args.p_recommendation]))
      .toEqual(neutral.world.db.rpcCalls.map((c) => [c.fn, c.args.p_recommendation]));
  });

  it('auditSpokenTurn is the S2 export (fixture self-check)', () => {
    expect(auditSpokenTurn(PAY_LINE).flags).toContain('pay');
    expect(vi.isMockFunction(auditSpokenTurn)).toBe(false);
  });
});
