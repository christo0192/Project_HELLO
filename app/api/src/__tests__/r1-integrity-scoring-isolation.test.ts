/**
 * M044 S02, design section 10 item 1 (MUST 11): integrity has NO effect on an outcome.
 *
 *  1. Structure: the integrity modules import nothing of scoring, verdict, status or assessment; the
 *     scoring side imports nothing of integrity except the ONE pure turn-exclusion helper, and only
 *     the assessment service imports it. Migration 0173 touches no scoring or status object.
 *  2. The helper: rows are only left out (indexes unchanged), only of the matching speaker, the
 *     exact-text backstop, and nothing at all for a transcript that never had a check.
 *  3. Behaviour: a session with flags, interventions and "concern" reviews runs through the real
 *     assessment (runR1Assessment, its status effect included) and gives the SAME scorer input, the
 *     same stored assessment row and the same status calls as a control session where the
 *     integrity turns never happened. (The SQL side, no function of the scoring or status lanes
 *     reading these tables, is pinned by the structure checks below; the tables' own rules run on
 *     real Postgres in app/supabase/tests/r1_integrity_assert.sql.)
 */
import { describe, expect, it, vi } from 'vitest';
import { readdirSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { ROUND_ID, SESSION_ID, baseTables, createFakeDb, happyRpc, type Row } from './support/r1-fake-db.js';
import { cleanLogRows, interviewRows, modelAnswer } from './support/r1-scorer.js';
import { runR1Assessment } from '../services/r1-assessment.js';
import { R1_METRICS } from '../lib/r1/rubric.js';
import {
  withoutR1IntegrityTurns, r1IntegrityExcludedTurns, r1IntegrityUtteranceCount,
  r1IntegrityTurnsToScore, r1IntegrityDistinctUtterances,
} from '../lib/r1/meet/integrity/scoring-exclusion.js';
import { R1_INTEGRITY_LINES } from '../lib/r1/meet/integrity/lines.js';
import type { R1TurnRow } from '../lib/r1/transcript.js';

const here = path.dirname(fileURLToPath(import.meta.url));
const src = path.resolve(here, '..');
const repo = path.resolve(src, '../../..');
const read = (file: string): string => readFileSync(file, 'utf8').replace(/\r\n/g, '\n');

function importsOf(file: string): string[] {
  const text = read(file);
  return [...text.matchAll(/(?:import|export)\s[^'";]*?from\s+['"]([^'"]+)['"]|import\s*\(\s*['"]([^'"]+)['"]\s*\)/g)]
    .map((match) => match[1] ?? match[2] ?? '');
}

function tsFiles(dir: string): string[] {
  const out: string[] = [];
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      if (entry.name !== '__tests__' && entry.name !== 'node_modules') out.push(...tsFiles(full));
    } else if (entry.name.endsWith('.ts') && !entry.name.endsWith('.test.ts')) {
      out.push(full);
    }
  }
  return out;
}

const INTEGRITY_DIR = path.join(src, 'lib/r1/meet/integrity');
/** Scoring, verdict, status and assessment modules (by file name). */
const OUTCOME_MODULE = /(^|\/)(verdict|scorer|staged-score|rubric|evidence|assessment-handler|r1-assessment|assessment|deck-facts|staged-gate|gate)(\.js)?$/;

describe('structure', () => {
  it('integrity modules import nothing of scoring, verdict, status or assessment', () => {
    const files = readdirSync(INTEGRITY_DIR).filter((name) => name.endsWith('.ts'));
    expect(files.length).toBeGreaterThanOrEqual(8);
    for (const name of files) {
      for (const spec of importsOf(path.join(INTEGRITY_DIR, name))) {
        expect(OUTCOME_MODULE.test(spec.replace(/\.js$/, '')), `${name} imports ${spec}`).toBe(false);
        expect(spec, `${name} imports ${spec}`).not.toMatch(/services\//);
      }
    }
  });

  it('the turn-exclusion helper is pure: it imports only the frozen lines', () => {
    expect(importsOf(path.join(INTEGRITY_DIR, 'scoring-exclusion.ts'))).toEqual(['./lines.js']);
    expect(importsOf(path.join(INTEGRITY_DIR, 'lines.ts'))).toEqual([]);
  });

  it('only the assessment service imports integrity on the scoring side, and only that helper', () => {
    const scoringSide = [
      ...tsFiles(path.join(src, 'services')),
      ...readdirSync(path.join(src, 'lib/r1')).filter((name) => name.endsWith('.ts')).map((name) => path.join(src, 'lib/r1', name)),
    ];
    const importers: string[] = [];
    for (const file of scoringSide) {
      const integrity = importsOf(file).filter((spec) => spec.includes('/integrity/'));
      if (integrity.length === 0) continue;
      importers.push(path.relative(src, file).replace(/\\/g, '/'));
      expect(integrity).toEqual(['../lib/r1/meet/integrity/scoring-exclusion.js']);
    }
    expect(importers).toEqual(['services/r1-assessment.ts']);
  });

  it('migration 0173 touches no scoring, verdict or status object', () => {
    const sql = read(path.join(repo, 'app/supabase/migrations/0173_r1_integrity_data.sql')).replace(/^\s*--.*$/gm, '').toLowerCase();
    for (const word of ['assessments', 'candidates', 'interview_rounds ', 'r1_apply_status_effect', 'r1_attach_assessment', 'transcript_turns', 'recommendation']) {
      expect(sql.includes(word), word).toBe(false);
    }
    // `vlm_verdict` is the vision AI's observation on a flag, not an interview verdict.
    expect(sql.replace(/vlm_verdict/g, '').includes('verdict')).toBe(false);
  });
});

describe('the helper', () => {
  const rows = [
    { turn_index: 10, speaker: 'bot', text: 'Tell me about your last role.' },
    { turn_index: 11, speaker: 'bot', text: R1_INTEGRITY_LINES.face_absent },
    { turn_index: 12, speaker: 'candidate', text: 'Sorry, my camera slipped.' },
    { turn_index: 13, speaker: 'bot', text: 'Thank you.' },
    { turn_index: 14, speaker: 'candidate', text: 'I led a team of five.' },
    { turn_index: 15, speaker: 'bot', text: `  ${R1_INTEGRITY_LINES.neutral_answer}  ` },
  ];

  it('leaves out the line and held replies by index, of the matching speaker only; indexes unchanged', () => {
    const kept = withoutR1IntegrityTurns(rows, [{ line_turn_index: 11, reply_turn_indexes: [12, 10] }]);
    expect(kept.map((row) => row.turn_index)).toEqual([10, 13, 14]);
    expect(kept[0]).toBe(rows[0]);
  });

  it('the backstop leaves out integrity lines without any report, never "Thank you."', () => {
    expect(withoutR1IntegrityTurns(rows, []).map((row) => row.turn_index)).toEqual([10, 12, 13, 14]);
  });

  it('a transcript that never had a check comes back unchanged', () => {
    const plain = interviewRows();
    expect(withoutR1IntegrityTurns(plain, [])).toEqual(plain);
    expect(withoutR1IntegrityTurns(plain, null)).toEqual(plain);
  });

  it('malformed reports leave nothing out', () => {
    expect(r1IntegrityExcludedTurns([null, 'x', { line_turn_index: -1, reply_turn_indexes: ['3', 1.5] }]))
      .toEqual({ bot: new Set(), candidate: new Set() });
  });

  it('utterance rows (0219) leave out only their OWN speaker\'s row at their index', () => {
    // A bot utterance at 12 (a candidate row) and a candidate utterance at 13 (a bot row) remove nothing.
    const utterances = [
      { speaker: 'bot', transcript_turn_index: 10 },
      { speaker: 'candidate', transcript_turn_index: 14 },
      { speaker: 'bot', transcript_turn_index: 12 },
      { speaker: 'candidate', transcript_turn_index: 13 },
    ];
    const kept = withoutR1IntegrityTurns(rows, [], utterances);
    expect(kept.map((row) => row.turn_index)).toEqual([12, 13]);
    expect(kept[0]).toBe(rows[2]);
    expect(r1IntegrityExcludedTurns(null, utterances)).toEqual({ bot: new Set([10, 12]), candidate: new Set([14, 13]) });
  });

  it('malformed utterance rows are skipped; none at all changes nothing', () => {
    const bad = [null, 7, { speaker: 'learner', transcript_turn_index: 10 }, { speaker: 'bot', transcript_turn_index: '10' },
      { speaker: 'bot', transcript_turn_index: -1 }, { speaker: 'candidate', transcript_turn_index: 2.5 }, { speaker: 'bot' }];
    expect(r1IntegrityExcludedTurns([], bad)).toEqual({ bot: new Set(), candidate: new Set() });
    const plain = interviewRows();
    expect(withoutR1IntegrityTurns(plain, [], [])).toEqual(plain);
    expect(withoutR1IntegrityTurns(plain, [], null)).toEqual(plain);
    expect(withoutR1IntegrityTurns(plain, [], bad)).toEqual(plain);
  });

  it('the utterance count is the LATEST session_facts integrity_utterances, else null', () => {
    const facts = (at: string, payload: unknown) => ({ event_type: 'session_facts', turn_index: null, family_id: null, payload, created_at: at });
    expect(r1IntegrityUtteranceCount([])).toBeNull();
    expect(r1IntegrityUtteranceCount(null)).toBeNull();
    expect(r1IntegrityUtteranceCount(cleanLogRows())).toBeNull();
    expect(r1IntegrityUtteranceCount([facts('2026-10-06T10:00:00Z', { integrity_utterances: 0 })])).toBe(0);
    // Latest by created_at, whatever the input order.
    expect(r1IntegrityUtteranceCount([
      facts('2026-10-06T10:05:00Z', { integrity_utterances: 7 }),
      facts('2026-10-06T10:00:00Z', { integrity_utterances: 3 }),
    ])).toBe(7);
    // The latest wins even when it carries no count.
    expect(r1IntegrityUtteranceCount([
      facts('2026-10-06T10:00:00Z', { integrity_utterances: 3 }),
      facts('2026-10-06T10:05:00Z', { roleplay_seconds: 700 }),
    ])).toBeNull();
    for (const value of [-1, 1.5, '4', null, Number.NaN]) {
      expect(r1IntegrityUtteranceCount([facts('2026-10-06T10:00:00Z', { integrity_utterances: value })])).toBeNull();
    }
    expect(r1IntegrityUtteranceCount([facts('2026-10-06T10:00:00Z', [4])])).toBeNull();
    expect(r1IntegrityUtteranceCount([{ event_type: 'time_cue', payload: { integrity_utterances: 4 } }])).toBeNull();
  });
});

describe('review M3: utterance rows are applied only while plausible', () => {
  // Candidate role-play turns at 3, 5, 7 and 9 (four), an icebreaker turn at 1, Lexy at the even indexes.
  const rows = [
    { turn_index: 0, speaker: 'bot', phase: 'icebreaker', text: 'Hi there.' },
    { turn_index: 1, speaker: 'candidate', phase: 'icebreaker', text: 'Hello.' },
    ...[2, 4, 6, 8].flatMap((n) => [
      { turn_index: n, speaker: 'bot', phase: 'roleplay', text: `Learner line ${n}.` },
      { turn_index: n + 1, speaker: 'candidate', phase: 'roleplay', text: `Advisor line ${n + 1}.` },
    ]),
  ];
  const held = (...indexes: number[]) => indexes.map((i) => ({ speaker: 'candidate', transcript_turn_index: i }));
  const said = (...indexes: number[]) => indexes.map((i) => ({ speaker: 'bot', transcript_turn_index: i }));
  const kept = (out: { rows: typeof rows }) => out.rows.map((row) => row.turn_index);

  it('0%: no held rows, nothing left out', () => {
    const out = r1IntegrityTurnsToScore(rows, [], []);
    expect(out.rows).toEqual(rows);
    expect(out.audit).toEqual({ heldApplied: true, heldTurns: 0, candidateTurns: 4, unknownIndex: 0, speakerMismatch: 0, heldAppliedFace: true, heldAppliedIdentity: true, heldTurnsIdentity: 0 });
  });

  it('exactly half of the role-play turns held: applied', () => {
    const out = r1IntegrityTurnsToScore(rows, [], held(3, 5));
    expect(kept(out)).toEqual([0, 1, 2, 4, 6, 7, 8, 9]);
    expect(out.audit).toMatchObject({ heldApplied: true, heldTurns: 2, candidateTurns: 4 });
  });

  it('half plus one: the whole held exclusion is ignored and the counts say why; bot rows still go', () => {
    const out = r1IntegrityTurnsToScore(rows, [], [...held(3, 5, 7), ...said(2)]);
    expect(kept(out)).toEqual([0, 1, 3, 4, 5, 6, 7, 8, 9]);
    expect(out.audit).toMatchObject({ heldApplied: false, heldTurns: 3, candidateTurns: 4 });
  });

  it('every candidate turn held: ignored, every candidate turn scored', () => {
    const out = r1IntegrityTurnsToScore(rows, [], held(1, 3, 5, 7, 9));
    expect(out.rows).toEqual(rows);
    expect(out.audit).toMatchObject({ heldApplied: false, heldTurns: 4, candidateTurns: 4 });
  });

  it('never every scorable turn: a lone icebreaker turn held with no role-play is not left out', () => {
    const short = rows.slice(0, 2);
    const out = r1IntegrityTurnsToScore(short, [], held(1));
    expect(out.rows).toEqual(short);
    expect(out.audit).toMatchObject({ heldApplied: false, heldTurns: 0, candidateTurns: 0 });
  });

  it('a held icebreaker turn within the share is applied (only role-play turns count toward the cap)', () => {
    const out = r1IntegrityTurnsToScore(rows, [], held(1, 3, 5));
    expect(kept(out)).toEqual([0, 2, 4, 6, 7, 8, 9]);
    expect(out.audit).toMatchObject({ heldApplied: true, heldTurns: 2, candidateTurns: 4 });
  });

  it('unknown indexes are ignored and counted, never an error', () => {
    const out = r1IntegrityTurnsToScore(rows, [], [...held(99, 100), ...said(98)]);
    expect(out.rows).toEqual(rows);
    expect(out.audit).toEqual({ heldApplied: true, heldTurns: 0, candidateTurns: 4, unknownIndex: 3, speakerMismatch: 0, heldAppliedFace: true, heldAppliedIdentity: true, heldTurnsIdentity: 0 });
  });

  it('a row of the other speaker is ignored and counted, never an error', () => {
    const out = r1IntegrityTurnsToScore(rows, [], [...held(2, 4), ...said(3)]);
    expect(out.rows).toEqual(rows);
    expect(out.audit).toEqual({ heldApplied: true, heldTurns: 0, candidateTurns: 4, unknownIndex: 0, speakerMismatch: 3, heldAppliedFace: true, heldAppliedIdentity: true, heldTurnsIdentity: 0 });
  });

  it('intervention replies are never capped (only the utterance rows are)', () => {
    const out = r1IntegrityTurnsToScore(rows, [{ line_turn_index: 2, reply_turn_indexes: [3, 5, 7] }], []);
    expect(kept(out)).toEqual([0, 1, 4, 6, 8, 9]);
  });

  it('the distinct count is of (speaker, turn index) keys; duplicates and unreadable rows are not counted', () => {
    expect(r1IntegrityDistinctUtterances([])).toBe(0);
    expect(r1IntegrityDistinctUtterances(null)).toBe(0);
    expect(r1IntegrityDistinctUtterances([...held(3, 3, 5), ...said(3, 3), null, { speaker: 'x', transcript_turn_index: 1 },
      { speaker: 'bot', transcript_turn_index: -1 }])).toBe(3);
  });
});

describe('behaviour: the same outcome with and without integrity rows', () => {
  const NOW = new Date('2026-10-06T10:30:00Z');
  /** The control interview, indexes spread (10, 20, ...) so integrity turns fit between them. */
  const control: R1TurnRow[] = interviewRows().map((row) => ({ ...row, turn_index: row.turn_index * 10 }));
  /** The same interview with one integrity check in the icebreaker (line 25, held reply 26). */
  const withCheck: R1TurnRow[] = [
    ...control,
    { turn_index: 25, speaker: 'bot', phase: 'icebreaker', text: R1_INTEGRITY_LINES.faces_multiple, interrupted: false },
    { turn_index: 26, speaker: 'candidate', phase: 'icebreaker', text: 'Oh, that is my brother, he is leaving now, sorry about that.', interrupted: false },
    { turn_index: 27, speaker: 'bot', phase: 'icebreaker', text: R1_INTEGRITY_LINES.neutral_answer, interrupted: false },
  ].sort((a, b) => a.turn_index - b.turn_index);

  function tables(turns: R1TurnRow[], integrity: boolean) {
    const t = baseTables();
    t.transcript_turns = turns.map((row) => ({ ...row, session_id: SESSION_ID, is_gate: false }));
    t.r1_admin_log = cleanLogRows().map((row) => ({ ...row, session_id: SESSION_ID, round_id: ROUND_ID }));
    if (integrity) {
      const flag: Row = { id: 'f1', flag8: 'f1f1f1f1', session_id: SESSION_ID, round_id: ROUND_ID, rule_id: 'faces_multiple', lexy: 'asked' };
      t.r1_integrity_flags = [flag];
      // The neutral answer (27) is not reported by index: the exact-text backstop leaves it out.
      t.r1_integrity_interventions = [{ session_id: SESSION_ID, round_id: ROUND_ID, flag_id: 'f1', flag8: 'f1f1f1f1', outcome: 'spoken', line_turn_index: 25, reply_turn_indexes: [26], after_check: 'persisted' }];
      t.r1_integrity_reviews = [{ flag_id: 'f1', session_id: SESSION_ID, round_id: ROUND_ID, decision: 'concern', note: 'second person', reviewed_by: 'u1' }];
    }
    return t;
  }

  async function run(turns: R1TurnRow[], integrity: boolean) {
    const rpc = happyRpc();
    const db = createFakeDb(tables(turns, integrity), rpc);
    const scores = Object.fromEntries(R1_METRICS.map((metric) => [metric.key, 3]));
    const infer = vi.fn(async (_prompt: string) => modelAnswer(control, scores));
    const result = await runR1Assessment(SESSION_ID, { client: db.client, infer, now: () => NOW });
    return { db, infer, result };
  }

  const strip = (row: Row): Row => {
    const { id: _id, created_at: _created, ...rest } = row;
    return rest;
  };

  it('scorer input, stored assessment, status calls and the result are identical', async () => {
    const a = await run(control, false);
    const b = await run(withCheck, true);
    // The transcript's delimiter carries a fresh random tag per call (prompt-injection fence).
    const prompts = (calls: unknown[][]) => calls.map((call) => String(call[0]).replace(/R1 TRANSCRIPT [0-9a-f]+\]/g, 'R1 TRANSCRIPT <tag>]'));
    expect(prompts(b.infer.mock.calls)).toEqual(prompts(a.infer.mock.calls));
    expect(b.infer.mock.calls.length).toBeGreaterThan(0);
    for (const prompt of b.infer.mock.calls.map((call) => String(call[0]))) {
      expect(prompt).not.toContain('my brother');
      expect(prompt).not.toContain(R1_INTEGRITY_LINES.faces_multiple);
      expect(prompt).not.toContain(R1_INTEGRITY_LINES.neutral_answer);
    }
    // The fake database numbers its rows; the generated assessment id is the one thing that differs.
    const same = (value: unknown): unknown => JSON.parse(JSON.stringify(value, (_key, inner: unknown) =>
      (typeof inner === 'string' && /^assessments-\d+$/.test(inner) ? 'ASSESSMENT' : inner)));
    expect(same(b.db.tables.assessments!.map(strip))).toEqual(same(a.db.tables.assessments!.map(strip)));
    expect(same(b.db.rpcCalls)).toEqual(same(a.db.rpcCalls));
    expect(same(b.result)).toEqual(same(a.result));
    // The assessment reads only the two intervention columns, and never a flag or a review.
    expect(b.db.fromCalls).toContain('r1_integrity_interventions');
    expect(b.db.fromCalls).not.toContain('r1_integrity_flags');
    expect(b.db.fromCalls).not.toContain('r1_integrity_reviews');
    // The integrity rows are untouched by the run.
    expect(b.db.tables.r1_integrity_reviews).toHaveLength(1);
  });

  it('review S1: a failed intervention read fails a NON-final attempt as main did (r1_integrity_read_error, nothing stored)', async () => {
    const db = createFakeDb(tables(withCheck, true), happyRpc());
    const from = db.client.from;
    let interventionReads = 0;
    db.client.from = (table: string) => {
      if (table !== 'r1_integrity_interventions') return from(table);
      interventionReads += 1;
      const q: Record<string, unknown> = {};
      for (const method of ['select', 'eq', 'limit']) q[method] = () => q;
      q.then = (resolve: (v: unknown) => unknown) => Promise.resolve({ data: null, error: { message: 'down' } }).then(resolve);
      return q;
    };
    const sleep = vi.fn(async (_ms: number) => undefined);
    const infer = vi.fn(async (_prompt: string) => modelAnswer(control, {}));
    await expect(runR1Assessment(SESSION_ID, { client: db.client, infer, now: () => NOW, sleep })).rejects.toThrow('r1_integrity_read_error');
    expect(interventionReads).toBe(4);
    expect(sleep.mock.calls.map((call) => call[0])).toEqual([500, 1000, 2000]);
    expect(infer).not.toHaveBeenCalled();
    expect(db.tables.assessments ?? []).toEqual([]);
    expect(db.rpcCalls).toEqual([]);
  });

  it('a failed intervention read NEVER blocks the verdict on the FINAL attempt: retried at 0.5, 1 and 2 s, then scored with the backstop and read_failed recorded', async () => {
    const db = createFakeDb(tables(withCheck, true), happyRpc());
    const from = db.client.from;
    let interventionReads = 0;
    db.client.from = (table: string) => {
      if (table !== 'r1_integrity_interventions') return from(table);
      interventionReads += 1;
      const q: Record<string, unknown> = {};
      for (const method of ['select', 'eq', 'limit']) q[method] = () => q;
      q.then = (resolve: (v: unknown) => unknown) => Promise.resolve({ data: null, error: { message: 'down' } }).then(resolve);
      return q;
    };
    const sleep = vi.fn(async (_ms: number) => undefined);
    const scores = Object.fromEntries(R1_METRICS.map((metric) => [metric.key, 3]));
    const infer = vi.fn(async (_prompt: string) => modelAnswer(control, scores));
    const result = await runR1Assessment(SESSION_ID, { client: db.client, infer, now: () => NOW, sleep, finalAttempt: true });
    expect(interventionReads).toBe(4);
    expect(sleep.mock.calls.map((call) => call[0])).toEqual([500, 1000, 2000]);
    expect(result).toMatchObject({ recommendation: 'advance', decides: true, reused: false });
    const row = db.tables.assessments![0]!;
    expect(row.recommendation).toBe('advance');
    expect(row.raw.r1.integrity_exclusion).toEqual({ complete: false, reasons: ['read_failed'] });
    expect(db.rpcCalls.map((call) => call.fn)).toEqual(['r1_attach_assessment', 'r1_apply_status_effect']);
    // The backstop still held: neither of Lexy's lines reached the scorer (the held reply, reported by
    // index only, could not be left out: that is what the warning says).
    for (const prompt of infer.mock.calls.map((call) => String(call[0]))) {
      expect(prompt).not.toContain(R1_INTEGRITY_LINES.faces_multiple);
      expect(prompt).not.toContain(R1_INTEGRITY_LINES.neutral_answer);
    }
  });

  it('utterance rows leave out her face lines and the held turns: the same outcome as the control', async () => {
    // Lexy's generated face lines (no backstop text) at 33 and 35, the candidate's held turn at 34.
    const withFace: R1TurnRow[] = [
      ...control,
      { turn_index: 33, speaker: 'bot', phase: 'icebreaker', text: 'Hey, I have lost you on camera for a second there.', interrupted: false },
      { turn_index: 34, speaker: 'candidate', phase: 'icebreaker', text: 'Sorry, the dog knocked my laptop over.', interrupted: false },
      { turn_index: 35, speaker: 'bot', phase: 'icebreaker', text: 'There you are, welcome back.', interrupted: false },
    ].sort((a, b) => a.turn_index - b.turn_index);
    const t = tables(withFace, false);
    t.r1_integrity_utterances = [
      { session_id: SESSION_ID, speaker: 'bot', transcript_turn_index: 33, kind: 'face_first', text: 'x' },
      { session_id: SESSION_ID, speaker: 'candidate', transcript_turn_index: 34, kind: 'candidate_held' },
      { session_id: SESSION_ID, speaker: 'bot', transcript_turn_index: 35, kind: 'face_ack', text: 'y' },
    ];
    t.r1_admin_log = t.r1_admin_log!.map((row) => (row.event_type === 'session_facts'
      ? { ...row, payload: { ...(row.payload as object), integrity_utterances: 3 } } : row));
    const db = createFakeDb(t, happyRpc());
    const scores = Object.fromEntries(R1_METRICS.map((metric) => [metric.key, 3]));
    const infer = vi.fn(async (_prompt: string) => modelAnswer(control, scores));
    const sleep = vi.fn(async (_ms: number) => undefined);
    await runR1Assessment(SESSION_ID, { client: db.client, infer, now: () => NOW, sleep });
    const a = await run(control, false);
    const prompts = (calls: unknown[][]) => calls.map((call) => String(call[0]).replace(/R1 TRANSCRIPT [0-9a-f]+\]/g, 'R1 TRANSCRIPT <tag>]'));
    expect(prompts(infer.mock.calls)).toEqual(prompts(a.infer.mock.calls));
    expect(sleep).not.toHaveBeenCalled();
    expect(db.tables.assessments![0]!.raw.r1.integrity_exclusion).toBeUndefined();
    expect(db.fromCalls).toContain('r1_integrity_utterances');
  });
});
