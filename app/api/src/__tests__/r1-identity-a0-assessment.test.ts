/**
 * Independent tests of A0 rule P5 at the assessment (design-v2, Packet A0; review fix in
 * services/r1-assessment.ts): the identity-held rows (`id-` episodes) are capped apart from the
 * face-held ones, the `implausible` record says which group was applied and which ignored, and a
 * session with no `id-` rows records and logs exactly what it did before. Bookkeeping only: no
 * verdict, score or status may differ. Written from the design, not from the builder's tests.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { ROUND_ID, SESSION_ID, baseTables, createFakeDb, happyRpc, type FakeDb, type Tables } from './support/r1-fake-db.js';
import { cleanLogRows, interviewRows, modelAnswer } from './support/r1-scorer.js';
import { R1_METRICS } from '../lib/r1/rubric.js';
import { runR1Assessment } from '../services/r1-assessment.js';

const NOW = new Date('2026-10-06T10:30:00Z');
const rows = interviewRows();
const roleplay = rows.filter((row) => row.speaker === 'candidate' && row.phase === 'roleplay');
const allScores = (score: number | null) => Object.fromEntries(R1_METRICS.map((metric) => [metric.key, score]));
const goodInfer = () => vi.fn(async (_prompt: string) => modelAnswer(rows, allScores(3)));

/** The session facts with `integrity_utterances: count` (none when undefined). */
const logWithCount = (count?: number) => cleanLogRows().map((row) => (row.event_type === 'session_facts' && count !== undefined
  ? { ...row, payload: { ...(row.payload as object), integrity_utterances: count } } : row));

/** A held candidate row on transcript turn `index` of episode `episode`. */
const heldRow = (index: number, episode: string) => ({
  session_id: SESSION_ID, round_id: ROUND_ID, speaker: 'candidate', transcript_turn_index: index, kind: 'candidate_held', episode_id: episode,
});
const face = (turns: readonly { turn_index: number }[]) => turns.map((row) => heldRow(row.turn_index, 'face-3-1'));
const identity = (turns: readonly { turn_index: number }[]) => turns.map((row) => heldRow(row.turn_index, 'id-voice-2-1'));

function tablesWith(utterances: unknown[] | null, count: number | undefined): Tables {
  const tables = baseTables();
  tables.transcript_turns = rows.map((row) => ({ ...row, session_id: SESSION_ID, is_gate: false }));
  tables.r1_admin_log = logWithCount(count).map((row) => ({ ...row, session_id: SESSION_ID, round_id: ROUND_ID }));
  if (utterances !== null) tables.r1_integrity_utterances = utterances as never;
  return tables;
}

interface Run {
  db: FakeDb;
  result: Awaited<ReturnType<typeof runR1Assessment>>;
  prompts: string[];
  warnLines: string[];
}

async function run(tables: Tables): Promise<Run> {
  const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
  warn.mockClear();
  const db = createFakeDb(tables, happyRpc());
  const infer = goodInfer();
  const result = await runR1Assessment(SESSION_ID, { client: db.client, infer, now: () => NOW, sleep: async () => undefined });
  const prompts = infer.mock.calls.map((call) => String(call[0]).replace(/R1 TRANSCRIPT [0-9a-f]+\]/g, 'R1 TRANSCRIPT <tag>]'));
  const warnLines = warn.mock.calls.map((call) => String(call[0])).filter((line) => line.includes('r1_integrity_exclusion_incomplete'));
  warn.mockRestore();
  return { db, result, prompts, warnLines };
}

/** Everything that decides: the result, the stored row without its integrity note, and the RPCs (status effect). */
function decisions(r: Run) {
  const row = structuredClone(r.db.tables.assessments![0]!) as Record<string, any>;
  if (row.raw?.r1) delete row.raw.r1.integrity_exclusion;
  // The fake's own row id and wall-clock created_at differ per run; nothing else may.
  const text = JSON.stringify({ result: r.result, row, rpc: r.db.rpcCalls })
    .replace(/assessments-\d+/g, 'assessments-<n>')
    .replace(/"created_at":"[^"]*"/g, '"created_at":"<t>"');
  return JSON.parse(text) as { result: Run['result']; row: Record<string, any>; rpc: Array<{ fn: string }> };
}

beforeEach(() => vi.restoreAllMocks());

describe('P5 at the assessment: identity group over its cap, face group under it', () => {
  const faceTurns = roleplay.slice(0, 1);
  const identityTurns = roleplay.slice(1, 7); // 6 of 11: 12 > 11, over its own cap

  it('the fixture is what the test needs: 11 role-play candidate turns, 1 face-held, 6 identity-held', () => {
    expect(roleplay).toHaveLength(11);
    expect(identityTurns.length * 2).toBeGreaterThan(roleplay.length);
    expect(faceTurns.length * 2).toBeLessThanOrEqual(roleplay.length);
  });

  it('the face-held turn is still left out of scoring; the identity-held turns are scored (the scorer input equals face-only)', async () => {
    const both = await run(tablesWith([...face(faceTurns), ...identity(identityTurns)], faceTurns.length + identityTurns.length));
    const faceOnly = await run(tablesWith(face(faceTurns), faceTurns.length));
    const none = await run(tablesWith(null, undefined));
    expect(both.prompts.length).toBeGreaterThan(0);
    expect(both.prompts).toEqual(faceOnly.prompts);
    expect(both.prompts).not.toEqual(none.prompts);
    for (const prompt of both.prompts) {
      expect(prompt).not.toContain(faceTurns[0]!.text);
      for (const turn of identityTurns) expect(prompt).toContain(turn.text);
    }
  });

  it('the stored note: implausible, held_applied_face true, held_applied_identity false, held_turns_identity 6', async () => {
    const both = await run(tablesWith([...face(faceTurns), ...identity(identityTurns)], faceTurns.length + identityTurns.length));
    expect(both.db.tables.assessments![0]!.raw.r1.integrity_exclusion).toEqual({
      complete: false,
      reasons: ['implausible'],
      held_turns: faceTurns.length + identityTurns.length,
      candidate_turns: roleplay.length,
      held_applied_face: true,
      held_applied_identity: false,
      held_turns_identity: identityTurns.length,
    });
  });

  it('one log line whose reason ends :face_applied:identity_ignored', async () => {
    const both = await run(tablesWith([...face(faceTurns), ...identity(identityTurns)], faceTurns.length + identityTurns.length));
    expect(both.warnLines).toHaveLength(1);
    const line = JSON.parse(both.warnLines[0]!) as Record<string, unknown>;
    expect(line.error_category).toBe('r1_integrity_exclusion_incomplete');
    expect(String(line.rejection_reason).endsWith(':face_applied:identity_ignored')).toBe(true);
    expect(line.rejection_reason).toBe('implausible:face_applied:identity_ignored');
    expect(both.warnLines[0]).not.toContain(faceTurns[0]!.text);
  });

  it('no verdict, score or status differs from the face-only run (and from a run with no rows)', async () => {
    const both = await run(tablesWith([...face(faceTurns), ...identity(identityTurns)], faceTurns.length + identityTurns.length));
    const faceOnly = await run(tablesWith(face(faceTurns), faceTurns.length));
    expect(both.result.recommendation).toBe('advance');
    expect(decisions(both)).toEqual(decisions(faceOnly));
    expect(faceOnly.db.tables.assessments![0]!.raw.r1).not.toHaveProperty('integrity_exclusion');
    const none = await run(tablesWith(null, undefined));
    expect(decisions(both).result.recommendation).toBe(decisions(none).result.recommendation);
    expect(decisions(both).rpc.map((call) => call.fn)).toEqual(decisions(none).rpc.map((call) => call.fn));
  });

  it('the mirror: face group over its cap, identity under it: face ignored, identity applied, said so', async () => {
    const faceMany = roleplay.slice(0, 6);
    const idOne = roleplay.slice(6, 7);
    const mirror = await run(tablesWith([...face(faceMany), ...identity(idOne)], 7));
    expect(mirror.db.tables.assessments![0]!.raw.r1.integrity_exclusion).toEqual({
      complete: false, reasons: ['implausible'], held_turns: 7, candidate_turns: 11,
      held_applied_face: false, held_applied_identity: true, held_turns_identity: 1,
    });
    expect(JSON.parse(mirror.warnLines[0]!).rejection_reason).toBe('implausible:face_ignored:identity_applied');
    for (const prompt of mirror.prompts) {
      expect(prompt).not.toContain(idOne[0]!.text);
      for (const turn of faceMany) expect(prompt).toContain(turn.text);
    }
  });

  it('both groups under their caps (some turn left): applied, no record, no log line', async () => {
    const ok = await run(tablesWith([...face(roleplay.slice(0, 2)), ...identity(roleplay.slice(2, 4))], 4));
    expect(ok.db.tables.assessments![0]!.raw.r1).not.toHaveProperty('integrity_exclusion');
    expect(ok.warnLines).toEqual([]);
  });
});

describe('P5 at the assessment: a session with no `id-` rows records exactly what it did before', () => {
  it('held rows on every candidate turn: the note and the log line are byte-identical to the pre-A0 shape', async () => {
    const candidates = rows.filter((row) => row.speaker === 'candidate');
    const r = await run(tablesWith(face(candidates), candidates.length));
    const stored = r.db.tables.assessments![0]!.raw.r1.integrity_exclusion;
    expect(JSON.stringify(stored)).toBe(JSON.stringify({ complete: false, reasons: ['implausible'], held_turns: 11, candidate_turns: 11 }));
    expect(r.warnLines).toHaveLength(1);
    const line = JSON.parse(r.warnLines[0]!) as Record<string, unknown>;
    expect(line.rejection_reason).toBe('implausible');
    expect(Object.keys(line).filter((key) => /held|face|identity/.test(key))).toEqual([]);
  });

  it('with a missing count too: the reasons join as before (count_unknown:implausible), no group words', async () => {
    const candidates = rows.filter((row) => row.speaker === 'candidate');
    const r = await run(tablesWith(face(candidates), undefined));
    expect(JSON.stringify(r.db.tables.assessments![0]!.raw.r1.integrity_exclusion))
      .toBe(JSON.stringify({ complete: false, reasons: ['count_unknown', 'implausible'], held_turns: 11, candidate_turns: 11 }));
    expect(JSON.parse(r.warnLines[0]!).rejection_reason).toBe('count_unknown:implausible');
  });

  it('a bot row in an `id-` episode is not an identity-HELD row: the record keeps the pre-A0 shape', async () => {
    const candidates = rows.filter((row) => row.speaker === 'candidate');
    const botTurn = rows.find((row) => row.speaker === 'bot' && row.phase === 'roleplay')!;
    const utterances = [
      ...face(candidates),
      { session_id: SESSION_ID, round_id: ROUND_ID, speaker: 'bot', transcript_turn_index: botTurn.turn_index, kind: 'identity_first', episode_id: 'id-voice-2-1', text: 'x' },
    ];
    const r = await run(tablesWith(utterances, utterances.length));
    expect(JSON.stringify(r.db.tables.assessments![0]!.raw.r1.integrity_exclusion))
      .toBe(JSON.stringify({ complete: false, reasons: ['implausible'], held_turns: 11, candidate_turns: 11 }));
    expect(JSON.parse(r.warnLines[0]!).rejection_reason).toBe('implausible');
  });

  it('no verdict, score or status differs from a run with no rows (nothing was left out)', async () => {
    const candidates = rows.filter((row) => row.speaker === 'candidate');
    const r = await run(tablesWith(face(candidates), candidates.length));
    const none = await run(tablesWith(null, undefined));
    expect(r.prompts).toEqual(none.prompts);
    expect(decisions(r)).toEqual(decisions(none));
  });
});
