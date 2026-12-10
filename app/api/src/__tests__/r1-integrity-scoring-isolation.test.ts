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
import { withoutR1IntegrityTurns, r1IntegrityExcludedTurns } from '../lib/r1/meet/integrity/scoring-exclusion.js';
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

  it('a failed intervention read fails the run (retried), never scores with held replies left in', async () => {
    const db = createFakeDb(tables(withCheck, true), happyRpc());
    const from = db.client.from;
    db.client.from = (table: string) => {
      if (table !== 'r1_integrity_interventions') return from(table);
      const q: Record<string, unknown> = {};
      for (const method of ['select', 'eq', 'limit']) q[method] = () => q;
      q.then = (resolve: (v: unknown) => unknown) => Promise.resolve({ data: null, error: { message: 'down' } }).then(resolve);
      return q;
    };
    const infer = vi.fn();
    await expect(runR1Assessment(SESSION_ID, { client: db.client, infer, now: () => NOW })).rejects.toThrow('r1_integrity_read_error');
    expect(infer).not.toHaveBeenCalled();
  });
});
