/**
 * M036 lane E (Defect 4): the evidence count must see an answer that S01
 * carried onto the next question's boundary.
 *
 * With the voice worker's S01 credit guard on, an answer split by the turn
 * detector ("Hmm, between." then the range) leaves the owning question's
 * progress row `asked_unanswered`, and the continuation rides the NEXT
 * boundary as an extra candidate turn: that row's `turn_count` (0086:
 * `len(p_turns)`, persisted on the per-item path too) is above the 2 turns
 * every other worker commit builds. Under PHONE_SCORE_CARRIED_ANSWERS (master
 * gated, default off, new phone scorings only) the coverage read credits the
 * owning row as answered. Flag off: the read and the count are byte-identical.
 *
 * Offline: Supabase, the LLM runner, the scorecard store, the notification
 * intent and the Ashby observer are mocked (same harness as
 * assessment-evidence-status.test.ts).
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { runAssessment, injectAssessmentRunner } from '../services/assessment.js';
import { carriedAnswerOwners } from '../lib/scorecards/evidence.js';
import { phoneCarriedAnswerCreditEnabled } from '../lib/scorecards/phone-policy.js';
import type { RoleScorecardVersion, ScorecardMetricModelResult } from '../lib/scorecards/contracts.js';

const {
  mockFrom, runClaudeJSONWithProvenance, insertNotificationIntent, observeAshbyCompletion, loadActiveRoleScorecard,
} = vi.hoisted(() => ({
  mockFrom: vi.fn(), runClaudeJSONWithProvenance: vi.fn(), insertNotificationIntent: vi.fn(),
  observeAshbyCompletion: vi.fn(), loadActiveRoleScorecard: vi.fn(),
}));

vi.mock('../lib/supabase.js', () => ({ supabase: { from: (...args: unknown[]) => mockFrom(...args) } }));
vi.mock('../lib/claude.js', () => ({ runClaudeJSONWithProvenance }));
vi.mock('../lib/notification-intent.js', () => ({ insertNotificationIntent }));
vi.mock('../integrations/ashby/completion-observer.js', () => ({ observeAshbyCompletion }));
vi.mock('../lib/scorecards/store.js', () => ({ loadActiveRoleScorecard }));

const CHAIN = ['select', 'insert', 'update', 'upsert', 'delete', 'eq', 'neq', 'in', 'is', 'order', 'limit', 'single',
  'maybeSingle'] as const;
interface Call { table: string; method: string; args: unknown[] }
type Result = { data: unknown; error: unknown };
let calls: Call[] = [];
let queues = new Map<string, Result[]>();
let defaults = new Map<string, Result>();
const ok = (data: unknown): Result => ({ data, error: null });
const setDefault = (table: string, value: Result) => defaults.set(table, value);
const queue = (table: string, ...values: Result[]) => queues.set(table, [...(queues.get(table) ?? []), ...values]);
const callsFor = (table: string, method?: string) =>
  calls.filter((c) => c.table === table && (method === undefined || c.method === method));

mockFrom.mockImplementation((table: string) => {
  const q = queues.get(table);
  const cfg = (q && q.length > 0 ? q.shift()! : defaults.get(table)) ?? { data: null, error: null };
  const builder: Record<string, unknown> = {};
  for (const m of CHAIN) {
    builder[m] = (...args: unknown[]) => {
      calls.push({ table, method: m, args: m === 'insert' ? JSON.parse(JSON.stringify(args)) : args });
      return builder;
    };
  }
  builder.then = (resolveFn: (v: unknown) => unknown) => Promise.resolve(cfg).then(resolveFn);
  builder.catch = (rejectFn: (e: unknown) => unknown) => Promise.resolve(cfg).catch(rejectFn);
  return builder;
});

const SESSION_ID = '00ace925-0000-4000-8000-0000000000a1';
const CANDIDATE_ID = '00000000-0000-4000-8000-0000000000a2';
const ROLE_ID = '00000000-0000-4000-8000-0000000000a3';
const rubric = { 1: 'Poor', 2: 'Average', 3: 'Good', 4: 'Excellent' } as const;
const activeScorecard: RoleScorecardVersion = {
  id: 'ver-1', roleId: ROLE_ID, version: 1, configurationHash: 'a'.repeat(64),
  metrics: [5000, 3000, 2000].map((weightBps, index) => ({
    id: `metric-${index}`, libraryMetricId: `library-${index}`, key: `metric_${index + 1}`, name: `Metric ${index + 1}`,
    instruction: 'Use direct transcript evidence.', rubric, weightBps, displayOrder: index,
  })),
};
const modelResults = (scores: Array<1 | 2 | 3 | 4 | null>): ScorecardMetricModelResult[] => scores.map((score, index) => ({
  configMetricId: `metric-${index}`, score, evidenceStatus: score === null ? 'insufficient_evidence' : 'scored',
  rationale: 'Grounded in the transcript.', evidenceRefs: ['turn:1'],
}));

/**
 * The real rig call 00ace925 (S17 new arm, foreground run): the progress rows
 * production would hold, with turn_count = len(turns) of each boundary.
 *   q7 (mandatory expected CTC): "Hmm, between."  -> asked_unanswered;
 *       its continuation "8.5 to 10 FPS." rides q8 (3 turns).
 *   q9: "No, I" -> asked_unanswered; its continuation rides q10 (3 turns).
 * Measured today: 6 of 10 answered. True: 8 of 10.
 */
const LEDGER_00ACE925 = [
  ['q1', 'asked_answered', 2], ['q2', 'asked_declined', 2], ['q3', 'asked_declined', 2],
  ['q4', 'asked_answered', 2], ['q5', 'asked_answered', 2], ['q6', 'asked_answered', 2],
  ['q7', 'asked_unanswered', 2], ['q8', 'asked_answered', 3], ['q9', 'asked_unanswered', 2],
  ['q10', 'asked_answered', 3],
].map(([key, disposition, turns], index) => ({
  question_key: key, question_index: index, source_event_id: `q:${key}`, turn_count: turns, disposition,
}));

const FLAGS_ON = { PHONE_M036_BUNDLE: 'on', PHONE_SCORE_CARRIED_ANSWERS: 'on' };

function session(over: Record<string, unknown> = {}) {
  return { id: SESSION_ID, candidate_id: CANDIDATE_ID, owner_id: null, role_id: ROLE_ID, status: 'completed',
    terminal_reason: 'conversation_complete', external_call_id: `phone-${SESSION_ID}`,
    started_at: '2026-11-05T10:56:00.000Z', ...over };
}
const insertPayloads = () => callsFor('assessments', 'insert').map((c) => c.args[0] as Record<string, unknown>);
const progressSelects = () => callsFor('phone_session_progress', 'select').map((c) => c.args[0]);

beforeEach(() => {
  vi.clearAllMocks();
  vi.unstubAllEnvs();
  for (const name of ['PHONE_M036_BUNDLE', 'PHONE_SCORE_CARRIED_ANSWERS', 'PHONE_SCORE_STT_AWARE',
    'PHONE_DATED_ROLE_FACTS']) vi.stubEnv(name, 'off');
  injectAssessmentRunner(null);
  calls = [];
  queues = new Map();
  defaults = new Map();
  setDefault('call_sessions', ok(session()));
  setDefault('transcript_turns', ok([
    { speaker: 'bot', text: 'What annual CTC are you expecting?' }, { speaker: 'candidate', text: 'Hmm, between.' },
    { speaker: 'bot', text: '[interrupted question] Got it.' }, { speaker: 'candidate', text: '8.5 to 10 FPS.' },
  ]));
  setDefault('candidates', ok({ name: 'Asha', parsed: null, decision_use_blocked_at: null }));
  setDefault('roles', ok({ title: 'Advisor', required_skills: [] }));
  setDefault('assessments', ok({ id: 'fresh-row' }));
  setDefault('phone_session_plans', ok({ question_count: 10 }));
  setDefault('phone_session_progress', ok(LEDGER_00ACE925));
  insertNotificationIntent.mockResolvedValue(undefined);
  observeAshbyCompletion.mockResolvedValue(undefined);
  loadActiveRoleScorecard.mockResolvedValue(activeScorecard);
  runClaudeJSONWithProvenance.mockResolvedValue({ data: { results: modelResults([3, 3, 3]) },
    requestedModel: 'deepseek-v4-pro' });
});

afterEach(() => { vi.unstubAllEnvs(); injectAssessmentRunner(null); });

describe('carriedAnswerOwners (pure)', () => {
  it('00ace925: credits q7 and q9, whose continuations ride q8 and q10', () => {
    expect(carriedAnswerOwners(LEDGER_00ACE925).map((row) => row.question_key)).toEqual(['q7', 'q9']);
  });

  it('is order-independent and skips the volunteered coverage rows 0086 writes', () => {
    const rows = [
      { question_key: 'q4', question_index: 3, source_event_id: 'q:q4', turn_count: 3, disposition: 'asked_answered' },
      // q1 covered q2 and q3: their rows share q1's turn count and source prefix.
      { question_key: 'q2', question_index: 1, source_event_id: 'q:q1:coverage:aa', turn_count: 2,
        disposition: 'volunteered_with_evidence' },
      { question_key: 'q1', question_index: 0, source_event_id: 'q:q1', turn_count: 2, disposition: 'asked_unanswered' },
      { question_key: 'q3', question_index: 2, source_event_id: 'q:q1:coverage:bb', turn_count: 2,
        disposition: 'volunteered_with_evidence' },
    ];
    expect(carriedAnswerOwners(rows).map((row) => row.question_key)).toEqual(['q1']);
  });

  it('credits only asked_unanswered owners of a row with MORE than the 2 base turns', () => {
    const pair = (owner: Record<string, unknown>, next: Record<string, unknown>) => carriedAnswerOwners([
      { question_key: 'q1', question_index: 0, source_event_id: 'q:q1', turn_count: 2, ...owner },
      { question_key: 'q2', question_index: 1, source_event_id: 'q:q2', disposition: 'asked_answered', ...next },
    ]).length;
    expect(pair({ disposition: 'asked_unanswered' }, { turn_count: 3 })).toBe(1);
    expect(pair({ disposition: 'asked_unanswered' }, { turn_count: 2 })).toBe(0);
    expect(pair({ disposition: 'asked_unanswered' }, { turn_count: null })).toBe(0);
    expect(pair({ disposition: 'asked_unanswered' }, { turn_count: '3' })).toBe(0);
    for (const disposition of ['asked_declined', 'not_delivered', 'skipped_bounded', 'asked_answered', null]) {
      expect(pair({ disposition }, { turn_count: 3 })).toBe(0);
    }
    // A first row with extra turns has no owner; malformed rows are ignored.
    expect(carriedAnswerOwners([{ question_key: 'q1', question_index: 0, source_event_id: 'q:q1', turn_count: 4,
      disposition: 'asked_answered' }, null, 'x', { question_index: 'nope' }] as never)).toEqual([]);
  });
});

describe('carriedAnswerOwners: explicit provenance (voice M036 S22)', () => {
  // The S22 worker names the answers a boundary's carried turns continue in
  // its source event id: `q:<key>:cv1:<own index>:<owner indexes>`.
  const row = (key: string, index: number, disposition: string, turns = 2, source = `q:${key}`) =>
    ({ question_key: key, question_index: index, source_event_id: source, turn_count: turns, disposition });
  const owners = (rows: Array<Record<string, unknown>>) => carriedAnswerOwners(rows).map((r) => r.question_key);

  it('a marked row credits exactly the owners it names, not the previous row', () => {
    expect(owners([
      row('q1', 0, 'asked_unanswered'),
      row('q2', 1, 'asked_unanswered'),
      row('q3', 2, 'asked_answered', 3, 'q:q3:cv1:2:0'),
    ])).toEqual(['q1']);
  });

  it('a self-owned marker credits nothing (the shape inference is not applied to it)', () => {
    expect(owners([
      row('q1', 0, 'asked_unanswered'),
      row('q2', 1, 'asked_answered', 3, 'q:q2:cv1:1:1'),
    ])).toEqual([]);
  });

  it('unmarked rows (an S22-off worker) keep the inherited shape inference', () => {
    expect(owners(LEDGER_00ACE925)).toEqual(['q7', 'q9']);
    expect(owners([
      row('q1', 0, 'asked_unanswered'),
      row('q2', 1, 'asked_answered', 3),
    ])).toEqual(['q1']);
  });

  it('mixed marked and unmarked rows: each row by its own rule', () => {
    expect(owners([
      row('q1', 0, 'asked_unanswered'),
      row('q2', 1, 'asked_unanswered', 3, 'q:q2:cv1:1:1'),   // self-owned: q1 not credited
      row('q3', 2, 'asked_answered', 3),                     // unmarked: q2 credited by shape
      row('q4', 3, 'asked_unanswered'),
      row('q5', 4, 'asked_answered', 4, 'q:q5:cv1:4:3.4'),   // q4 (and itself)
    ])).toEqual(['q2', 'q4']);
  });

  it('two rows crediting one owner credit it once, in plan order', () => {
    expect(owners([
      row('q3', 2, 'asked_answered', 3, 'q:q3:cv1:2:0'),
      row('q1', 0, 'asked_unanswered'),
      row('q2', 1, 'asked_answered', 3, 'q:q2:cv1:1:0'),
    ])).toEqual(['q1']);
  });

  it('only asked_unanswered owners below the row are credited', () => {
    for (const disposition of ['asked_declined', 'not_delivered', 'skipped_bounded', 'asked_answered', null]) {
      expect(owners([row('q1', 0, disposition as string), row('q2', 1, 'asked_answered', 3, 'q:q2:cv1:1:0')]))
        .toEqual([]);
    }
    // An owner index that is not lower than the row's own is never credited.
    expect(owners([
      row('q2', 1, 'asked_answered', 3, 'q:q2:cv1:1:2'),
      row('q3', 2, 'asked_unanswered'),
    ])).toEqual([]);
    // An owner that names no primary row credits nothing.
    expect(owners([row('q2', 1, 'asked_answered', 3, 'q:q2:cv1:1:0')])).toEqual([]);
  });

  it('a malformed or foreign marker fails closed: no credit and no shape inference', () => {
    for (const source of ['q:q2:cv1:7:0', 'q:qX:cv1:1:0', 'q:q2:cv1:1:', 'q:q2:cv1:1:a', 'q:q2:cv1:1:0.0.0.0.0',
      'x:q2:cv1:1:0']) {
      expect(owners([row('q1', 0, 'asked_unanswered'), row('q2', 1, 'asked_answered', 3, source)]), source)
        .toEqual([]);
    }
  });

  it('reads the production shape: the scorer selects no question_key', () => {
    const bare = (index: number, disposition: string, turns: number, source: string) =>
      ({ question_index: index, source_event_id: source, turn_count: turns, disposition });
    const rows = [bare(0, 'asked_unanswered', 2, 'q:q1'), bare(1, 'asked_unanswered', 2, 'q:q2'),
      bare(2, 'asked_answered', 3, 'q:q3:cv1:2:0')];
    expect(carriedAnswerOwners(rows).map((r) => r.question_index)).toEqual([0]);
    expect(carriedAnswerOwners([bare(0, 'asked_unanswered', 2, 'q:q1'),
      bare(1, 'asked_answered', 3, 'q:q2:cv1:9:0')])).toEqual([]);
  });

  it('coverage rows of a marked boundary stay skipped', () => {
    expect(owners([
      row('q1', 0, 'asked_unanswered'),
      row('q2', 1, 'asked_answered', 3, 'q:q2:cv1:1:0'),
      { question_key: 'q3', question_index: 2, source_event_id: 'q:q2:cv1:1:0:coverage:ab', turn_count: 3,
        disposition: 'volunteered_with_evidence' },
    ])).toEqual(['q1']);
  });
});

describe('PHONE_SCORE_CARRIED_ANSWERS reader', () => {
  it('needs the master and the child (trimmed, case-insensitive on), phone, first score only', () => {
    const on = (env: Record<string, string>, input: { channel: 'phone' | 'browser'; isRescore?: boolean } =
      { channel: 'phone' }) => {
      vi.unstubAllEnvs();
      for (const [k, v] of Object.entries({ PHONE_M036_BUNDLE: 'off', PHONE_SCORE_CARRIED_ANSWERS: 'off', ...env })) {
        vi.stubEnv(k, v);
      }
      return phoneCarriedAnswerCreditEnabled(input);
    };
    expect(on(FLAGS_ON)).toBe(true);
    expect(on({ PHONE_M036_BUNDLE: ' ON ', PHONE_SCORE_CARRIED_ANSWERS: '\tOn\n' })).toBe(true);
    expect(on({ ...FLAGS_ON, PHONE_M036_BUNDLE: 'off' })).toBe(false);
    expect(on({ ...FLAGS_ON, PHONE_SCORE_CARRIED_ANSWERS: 'off' })).toBe(false);
    expect(on({ ...FLAGS_ON, PHONE_SCORE_CARRIED_ANSWERS: 'true' })).toBe(false);
    expect(on({ PHONE_SCORE_CARRIED_ANSWERS: 'on' })).toBe(false);
    expect(on(FLAGS_ON, { channel: 'browser' })).toBe(false);
    expect(on(FLAGS_ON, { channel: 'phone', isRescore: true })).toBe(false);
    expect(phoneCarriedAnswerCreditEnabled({ channel: 'phone' }, { master: 'on', carriedAnswers: 'on' })).toBe(true);
    expect(phoneCarriedAnswerCreditEnabled({ channel: 'phone' }, { master: 'off', carriedAnswers: 'on' })).toBe(false);
  });
});

describe('phone first score: the evidence count with a carried continuation (00ace925)', () => {
  it('flag OFF (master on, child off): the read and the count are unchanged, 6 of 10', async () => {
    vi.stubEnv('PHONE_M036_BUNDLE', 'on');
    await runAssessment(SESSION_ID, { source: 'phone' });
    expect(progressSelects()).toEqual(['disposition']);
    expect(insertPayloads()[0]).toMatchObject({ evidence_grade: 'decision', evidence_reason: 'complete_call',
      evidence_answered: 6, evidence_planned: 10 });
  });

  it('master OFF with the child on: unchanged, 6 of 10', async () => {
    vi.stubEnv('PHONE_SCORE_CARRIED_ANSWERS', 'on');
    await runAssessment(SESSION_ID, { source: 'phone' });
    expect(progressSelects()).toEqual(['disposition']);
    expect(insertPayloads()[0]).toMatchObject({ evidence_answered: 6, evidence_planned: 10 });
  });

  it('flag ON: q7 and q9 count as answered, 8 of 10', async () => {
    for (const [k, v] of Object.entries(FLAGS_ON)) vi.stubEnv(k, v);
    await runAssessment(SESSION_ID, { source: 'phone' });
    expect(progressSelects()).toEqual(['disposition,question_index,source_event_id,turn_count']);
    expect(insertPayloads()[0]).toMatchObject({ evidence_grade: 'decision', evidence_reason: 'complete_call',
      evidence_answered: 8, evidence_planned: 10 });
  });

  it('flag ON, partial call: the carried answer can lift a thin call to a decision (owner-visible direction)', async () => {
    for (const [k, v] of Object.entries(FLAGS_ON)) vi.stubEnv(k, v);
    // A 4-question plan cut before q4: q1 answered, q2 split ("Hmm,
    // between.") and carried onto q3, q3 answered. 3/4 is the partial
    // decision floor (PARTIAL_DECISION): today 2/4 holds the card.
    setDefault('phone_session_plans', ok({ question_count: 4 }));
    const rows = [
      { question_key: 'q1', question_index: 0, source_event_id: 'q:q1', turn_count: 2, disposition: 'asked_answered' },
      { question_key: 'q2', question_index: 1, source_event_id: 'q:q2', turn_count: 2, disposition: 'asked_unanswered' },
      { question_key: 'q3', question_index: 2, source_event_id: 'q:q3', turn_count: 3, disposition: 'asked_answered' },
    ];
    setDefault('phone_session_progress', ok(rows));
    const partial = { source: 'phone' as const, partial: true, covered: 3, total: 4,
      disconnectReason: 'candidate_hangup' };
    await runAssessment(SESSION_ID, partial);
    expect(insertPayloads()[0]).toMatchObject({ evidence_grade: 'decision', evidence_reason: 'partial_sufficient',
      evidence_answered: 3, evidence_planned: 4 });
    // The same call with the child off is the unchanged 2/4 thin grade.
    calls = [];
    vi.stubEnv('PHONE_SCORE_CARRIED_ANSWERS', 'off');
    await runAssessment(SESSION_ID, partial);
    expect(insertPayloads()[0]).toMatchObject({ evidence_grade: 'insufficient', evidence_reason: 'partial_thin',
      evidence_answered: 2, evidence_planned: 4 });
  });

  it('flag ON, S22 worker: a self-owned carried turn credits no earlier row (3 of 4, not the shape guess 4)',
    async () => {
      for (const [k, v] of Object.entries(FLAGS_ON)) vi.stubEnv(k, v);
      setDefault('phone_session_plans', ok({ question_count: 4 }));
      // Production read shape: no question_key column.
      setDefault('phone_session_progress', ok([
        { question_index: 0, source_event_id: 'q:q1', turn_count: 2, disposition: 'asked_answered' },
        { question_index: 1, source_event_id: 'q:q2', turn_count: 2, disposition: 'asked_unanswered' },
        { question_index: 2, source_event_id: 'q:q3:cv1:2:2', turn_count: 3, disposition: 'asked_answered' },
        { question_index: 3, source_event_id: 'q:q4', turn_count: 2, disposition: 'asked_answered' },
      ]));
      await runAssessment(SESSION_ID, { source: 'phone' });
      expect(insertPayloads()[0]).toMatchObject({ evidence_answered: 3, evidence_planned: 4 });
      // The same rows marked as continuing q2 credit q2.
      calls = [];
      setDefault('phone_session_progress', ok([
        { question_index: 0, source_event_id: 'q:q1', turn_count: 2, disposition: 'asked_answered' },
        { question_index: 1, source_event_id: 'q:q2', turn_count: 2, disposition: 'asked_unanswered' },
        { question_index: 2, source_event_id: 'q:q3:cv1:2:1', turn_count: 3, disposition: 'asked_answered' },
        { question_index: 3, source_event_id: 'q:q4', turn_count: 2, disposition: 'asked_answered' },
      ]));
      await runAssessment(SESSION_ID, { source: 'phone' });
      expect(insertPayloads()[0]).toMatchObject({ evidence_answered: 4, evidence_planned: 4 });
    });

  it('flag ON: a NULL (pre-0086) disposition keeps the count unmeasured', async () => {
    for (const [k, v] of Object.entries(FLAGS_ON)) vi.stubEnv(k, v);
    setDefault('phone_session_progress', ok(LEDGER_00ACE925.map((row, i) => (i === 0 ? { ...row, disposition: null }
      : row))));
    await runAssessment(SESSION_ID, { source: 'phone' });
    expect(insertPayloads()[0]).toMatchObject({ evidence_answered: null, evidence_planned: 10 });
  });

  it('flag ON: a rescore never re-measures with the credit (copied or legacy recompute)', async () => {
    for (const [k, v] of Object.entries(FLAGS_ON)) vi.stubEnv(k, v);
    setDefault('call_sessions', ok(session({ terminal_reason: 'assessment_done' })));
    queue('assessments',
      ok(null),
      ok({ id: 'prior', revision: 1, created_at: '2026-11-05T11:00:00Z' }),
      ok({ evidence_grade: null, evidence_reason: null, partial: false, raw: {} }),
      ok({ id: 'rev-2' }));
    await runAssessment(SESSION_ID, { rescore: { requestId: 'req-1' } });
    expect(progressSelects()).toEqual(['disposition']);
    expect(insertPayloads()[0]).toMatchObject({ revision: 2, evidence_answered: 6, evidence_planned: 10 });
  });
});

describe('PHONE_SCORE_CARRIED_ANSWERS declaration', () => {
  const read = (relative: string) => readFileSync(fileURLToPath(new URL(relative, import.meta.url)), 'utf8');
  it('is one API bundle child of the committed contract with no dependency rule', () => {
    const contract = JSON.parse(read('../../../../config/m036-bundle-profile.json'));
    expect(contract.apps.api.children).toContainEqual(
      { name: 'PHONE_SCORE_CARRIED_ANSWERS', slice: 'S01', requires: [], profileRequires: [] });
    expect(contract.apps.voice.children.map((c: { name: string }) => c.name)).not.toContain('PHONE_SCORE_CARRIED_ANSWERS');
  });
});
