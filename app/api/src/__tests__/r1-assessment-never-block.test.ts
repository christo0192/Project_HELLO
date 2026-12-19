/**
 * Independent tests (Lexy vision PR 2, brief `pr2-api-utterances.md`): NOTHING in the integrity reads
 * may block, fail or dead-letter an R1 verdict.
 *
 * Written from the brief, not from the builder's tests. Every way the two integrity reads
 * (`r1_integrity_interventions`, `r1_integrity_utterances`) can fail or come up short is driven
 * through the REAL `runR1Assessment` (and, for the dead-letter question, the REAL queue handler) over
 * the shared in-memory database. For each the run must:
 *   - resolve (never reject), on the FINAL attempt too, with the verdict the control run gives;
 *   - stay inside the bounded wait (retries 0.5, 1, 2 s; a poll every 2 s for at most 20 s; about 24 s
 *     worst case), measured as the total injected sleep;
 *   - record the right closed reason in `raw.r1.integrity_exclusion = { complete: false, reasons }`
 *     (absent when nothing is missing) and log `r1_integrity_exclusion_incomplete` exactly once.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  ROUND_ID,
  SESSION_ID,
  baseTables,
  createFakeDb,
  happyRpc,
  type FakeDb,
  type Row,
  type Tables,
} from './support/r1-fake-db.js';
import { cleanLogRows, interviewRows, modelAnswer } from './support/r1-scorer.js';
import { runR1Assessment } from '../services/r1-assessment.js';
import { createR1AssessmentHandler } from '../lib/r1/assessment-handler.js';
import { R1_METRICS } from '../lib/r1/rubric.js';
import type { QueueJob } from '../lib/queue/types.js';

const NOW = new Date('2026-10-06T10:30:00Z');
const INTERVENTIONS = 'r1_integrity_interventions';
const UTTERANCES = 'r1_integrity_utterances';
const CLOSED_REASONS = ['read_failed', 'rows_missing', 'count_unknown'];
/** The brief: "The worst case adds about 24 s" (0.5 + 1 + 2 s of retries, then 20 s of polling). */
const WORST_CASE_MS = 24_000;

const turns = interviewRows();
const scores = Object.fromEntries(R1_METRICS.map((metric) => [metric.key, 3]));
const infer = () => vi.fn(async (_prompt: string) => modelAnswer(turns, scores));

/** The session facts, with `integrity_utterances: count` when a count is given. */
function logRows(count?: unknown) {
  return cleanLogRows().map((row) => (row.event_type === 'session_facts' && count !== undefined
    ? { ...row, payload: { ...(row.payload as Record<string, unknown>), integrity_utterances: count } }
    : row));
}

/** `n` bot utterance rows at indexes the transcript does not have (so nothing real is left out). */
function utteranceRows(n: number, from = 50_000): Row[] {
  return Array.from({ length: n }, (_v, i) => ({
    session_id: SESSION_ID, round_id: ROUND_ID, speaker: 'bot', transcript_turn_index: from + i, kind: 'face_repeat', text: 'x',
  }));
}

function tables(options: { count?: unknown; utterances?: number; turnRows?: typeof turns } = {}): Tables {
  const t = baseTables();
  t.transcript_turns = (options.turnRows ?? turns).map((row) => ({ ...row, session_id: SESSION_ID, is_gate: false }));
  t.r1_admin_log = logRows(options.count).map((row) => ({ ...row, session_id: SESSION_ID, round_id: ROUND_ID }));
  if (options.utterances !== undefined) t[UTTERANCES] = utteranceRows(options.utterances);
  return t;
}

type Step = 'ok' | 'error' | 'reject' | 'throw' | 'not_array' | 'hang';

interface Scripted {
  /** Reads of the table so far (every `.from(table)`). */
  reads: number;
  /** The `select` columns, `limit` values and `eq` filters asked of the table. */
  selects: unknown[];
  limits: unknown[];
  eqs: unknown[][];
}

/**
 * Script the reads of one integrity table: read N (1-based) behaves as `plan(N)`. `ok` is the fake
 * database's real answer; the others fail in the ways a PostgREST read can.
 */
function script(db: FakeDb, table: string, plan: (read: number) => Step): Scripted {
  const state: Scripted = { reads: 0, selects: [], limits: [], eqs: [] };
  const from = db.client.from;
  db.client.from = (name: string) => {
    if (name !== table) return from(name);
    state.reads += 1;
    const step = plan(state.reads);
    if (step === 'throw') throw new Error('fetch failed: socket hang up');
    const recorded = step === 'ok' ? from(name) : {};
    const realSelect = recorded.select;
    const realEq = recorded.eq;
    const realLimit = recorded.limit;
    recorded.select = (columns: unknown) => { state.selects.push(columns); return realSelect ? realSelect(columns) : recorded; };
    recorded.eq = (key: unknown, value: unknown) => { state.eqs.push([key, value]); return realEq ? realEq(key, value) : recorded; };
    recorded.limit = (n: unknown) => { state.limits.push(n); return realLimit ? realLimit(n) : recorded; };
    if (step !== 'ok') {
      recorded.order = () => recorded;
      recorded.then = (resolve: (value: unknown) => unknown, reject?: (error: unknown) => unknown) => {
        if (step === 'hang') return new Promise(() => undefined);
        if (step === 'reject') return Promise.reject(new Error('TypeError: fetch failed')).then(resolve, reject);
        if (step === 'not_array') return Promise.resolve({ data: { unexpected: true }, error: null }).then(resolve, reject);
        return Promise.resolve({ data: null, error: { code: '08006', message: 'connection failure' } }).then(resolve, reject);
      };
    }
    return recorded;
  };
  return state;
}

const always = (step: Step) => (): Step => step;
const firstThen = (step: Step, times = 1) => (read: number): Step => (read <= times ? step : 'ok');

interface Run {
  db: FakeDb;
  sleeps: number[];
  total: number;
  result: Awaited<ReturnType<typeof runR1Assessment>>;
  row: Row;
  warnings: string[];
}

let captured: string[] = [];

beforeEach(() => {
  vi.restoreAllMocks();
  captured = [];
  const capture = (...args: unknown[]) => { captured.push(args.map(String).join(' ')); };
  vi.spyOn(console, 'warn').mockImplementation(capture);
  vi.spyOn(console, 'error').mockImplementation(capture);
  vi.spyOn(console, 'log').mockImplementation(capture);
});
afterEach(() => {
  vi.restoreAllMocks();
  vi.useRealTimers();
});

/**
 * One FINAL-attempt run (the attempt that would dead-letter), with the scripted reads applied by
 * `arrange` and every wait recorded instead of slept.
 */
async function run(t: Tables, arrange: (db: FakeDb) => void = () => undefined, onSleep?: (db: FakeDb, n: number) => void): Promise<Run> {
  const db = createFakeDb(t, happyRpc());
  arrange(db);
  const sleeps: number[] = [];
  const sleep = vi.fn(async (ms: number) => {
    sleeps.push(ms);
    onSleep?.(db, sleeps.length);
  });
  const result = await runR1Assessment(SESSION_ID, { client: db.client, infer: infer(), now: () => NOW, finalAttempt: true, sleep });
  expect(db.tables.assessments).toHaveLength(1);
  return {
    db,
    sleeps,
    total: sleeps.reduce((sum, ms) => sum + ms, 0),
    result,
    row: db.tables.assessments![0]!,
    warnings: captured.filter((line) => line.includes('r1_integrity_exclusion_incomplete')),
  };
}

/** The control: nothing missing, nothing failing. */
async function control(): Promise<Run> {
  return run(tables());
}

/** The stored row without the generated id/time and without the integrity field. */
function comparable(row: Row): unknown {
  const { id: _id, created_at: _created, ...rest } = row;
  const copy = JSON.parse(JSON.stringify(rest)) as Row;
  delete copy.raw?.r1?.integrity_exclusion;
  return JSON.parse(JSON.stringify(copy, (_key, value: unknown) => (typeof value === 'string' && /^assessments-\d+$/.test(value) ? 'A' : value)));
}

/** A verdict stood: scored, acted on, never a human_review placeholder. */
function expectVerdictStood(r: Run): void {
  expect(r.result).toMatchObject({ recommendation: 'advance', decides: true, reused: false });
  expect(r.row.recommendation).toBe('advance');
  expect(r.row.raw.r1.outcome).not.toBe('scoring_failed');
  expect(r.db.rpcCalls.map((call) => call.fn)).toEqual(['r1_attach_assessment', 'r1_apply_status_effect']);
  expect(r.db.rpcCalls[0]!.args).toMatchObject({ p_recommendation: 'advance' });
}

function expectReasons(r: Run, reasons: string[] | null): void {
  if (reasons === null) {
    expect(r.row.raw.r1).not.toHaveProperty('integrity_exclusion');
    expect(r.warnings).toEqual([]);
    return;
  }
  expect(r.row.raw.r1.integrity_exclusion).toEqual({ complete: false, reasons });
  for (const reason of r.row.raw.r1.integrity_exclusion.reasons) expect(CLOSED_REASONS).toContain(reason);
  // Logged once, whatever the number of reasons and retries.
  expect(r.warnings).toHaveLength(1);
}

describe('a read that fails once then succeeds: one wait of 0.5 s, no warning, the same verdict', () => {
  const failures: Step[] = ['error', 'reject', 'throw', 'not_array'];
  for (const table of [INTERVENTIONS, UTTERANCES]) {
    for (const step of failures) {
      it(`${table}: ${step} on the first read`, async () => {
        let scripted: Scripted | undefined;
        const r = await run(tables({ count: 2, utterances: 2 }), (db) => { scripted = script(db, table, firstThen(step)); });
        expect(scripted!.reads).toBe(2);
        expect(r.sleeps).toEqual([500]);
        expectVerdictStood(r);
        expectReasons(r, null);
        expect(comparable(r.row)).toEqual(comparable((await control()).row));
      });
    }
  }

  it('both tables fail on the first read: ONE shared wait of 0.5 s, not one per table', async () => {
    let a: Scripted | undefined;
    let b: Scripted | undefined;
    const r = await run(tables(), (db) => {
      a = script(db, INTERVENTIONS, firstThen('error'));
      b = script(db, UTTERANCES, firstThen('reject'));
    });
    expect([a!.reads, b!.reads]).toEqual([2, 2]);
    expect(r.sleeps).toEqual([500]);
    expectReasons(r, null);
  });

  it('a read that recovers on the LAST retry (after 0.5, 1 and 2 s) leaves no warning', async () => {
    let scripted: Scripted | undefined;
    const r = await run(tables(), (db) => { scripted = script(db, UTTERANCES, firstThen('error', 3)); });
    expect(scripted!.reads).toBe(4);
    expect(r.sleeps).toEqual([500, 1000, 2000]);
    expectReasons(r, null);
  });
});

describe('a read that fails on every try: retried after 0.5, 1 and 2 s, then the verdict stands with read_failed', () => {
  const failures: Step[] = ['error', 'reject', 'throw', 'not_array'];
  for (const table of [INTERVENTIONS, UTTERANCES]) {
    const other = table === INTERVENTIONS ? UTTERANCES : INTERVENTIONS;
    for (const step of failures) {
      it(`${table}: ${step} every time (the other table succeeds once and is not re-read)`, async () => {
        let failing: Scripted | undefined;
        let healthy: Scripted | undefined;
        const r = await run(tables(), (db) => {
          failing = script(db, table, always(step));
          healthy = script(db, other, always('ok'));
        });
        expect(failing!.reads).toBe(4);
        expect(healthy!.reads).toBe(1);
        expect(r.sleeps).toEqual([500, 1000, 2000]);
        expect(r.total).toBe(3500);
        expectVerdictStood(r);
        expectReasons(r, ['read_failed']);
        // Apart from the warning, the stored assessment is exactly the control's.
        expect(comparable(r.row)).toEqual(comparable((await control()).row));
      });
    }
  }

  it('both tables fail every time: still one set of retries, read_failed listed ONCE', async () => {
    const r = await run(tables({ count: 3 }), (db) => {
      script(db, INTERVENTIONS, always('error'));
      script(db, UTTERANCES, always('throw'));
    });
    expect(r.sleeps).toEqual([500, 1000, 2000]);
    expectVerdictStood(r);
    expectReasons(r, ['read_failed']);
  });

  it('a failed utterance read is not polled even when the facts carry a count (nothing to count)', async () => {
    const r = await run(tables({ count: 5, utterances: 1 }), (db) => { script(db, UTTERANCES, always('error')); });
    expect(r.sleeps).toEqual([500, 1000, 2000]);
    expectReasons(r, ['read_failed']);
  });
});

describe('rows short of the session facts count: a poll every 2 s for at most 20 s, then the verdict stands', () => {
  it('rows never arrive: ten waits of 2 s (20 s), eleven reads, rows_missing', async () => {
    let scripted: Scripted | undefined;
    const r = await run(tables({ count: 6, utterances: 4 }), (db) => { scripted = script(db, UTTERANCES, always('ok')); });
    expect(r.sleeps).toEqual(Array(10).fill(2000));
    expect(r.total).toBe(20_000);
    expect(scripted!.reads).toBe(11);
    expectVerdictStood(r);
    expectReasons(r, ['rows_missing']);
  });

  it('the count says rows were posted but none were read: rows_missing after the poll', async () => {
    const r = await run(tables({ count: 2 }));
    expect(r.total).toBe(20_000);
    expectVerdictStood(r);
    expectReasons(r, ['rows_missing']);
  });

  for (const arriveAfter of [1, 5, 10]) {
    it(`the missing row lands during wait ${arriveAfter}: the poll stops there and no warning is recorded`, async () => {
      const r = await run(tables({ count: 3, utterances: 2 }), () => undefined, (db, n) => {
        if (n === arriveAfter) db.tables[UTTERANCES]!.push(...utteranceRows(1, 60_000));
      });
      expect(r.sleeps).toEqual(Array(arriveAfter).fill(2000));
      expectVerdictStood(r);
      expectReasons(r, null);
    });
  }

  it('rows land one at a time across the poll: it keeps polling until all are there', async () => {
    const r = await run(tables({ count: 5, utterances: 1 }), () => undefined, (db, n) => {
      if (n <= 4) db.tables[UTTERANCES]!.push(...utteranceRows(1, 70_000 + n));
    });
    expect(r.sleeps).toEqual([2000, 2000, 2000, 2000]);
    expectReasons(r, null);
  });

  it('a re-read that fails during the poll keeps what was read and goes on polling', async () => {
    let scripted: Scripted | undefined;
    const r = await run(tables({ count: 3, utterances: 2 }), (db) => {
      // Read 1 ok (2 rows), reads 2 and 3 (the first two polls) fail, then ok.
      scripted = script(db, UTTERANCES, (read) => (read === 2 || read === 3 ? 'error' : 'ok'));
    }, (db, n) => {
      if (n === 3) db.tables[UTTERANCES]!.push(...utteranceRows(1, 80_000));
    });
    expect(scripted!.reads).toBe(4);
    expect(r.sleeps).toEqual([2000, 2000, 2000]);
    expectReasons(r, null);
  });

  it('re-reads that throw or reject during the poll never fail the run', async () => {
    const r = await run(tables({ count: 3, utterances: 2 }), (db) => {
      script(db, UTTERANCES, (read) => (read === 1 ? 'ok' : read % 2 === 0 ? 'throw' : 'reject'));
    });
    expect(r.total).toBe(20_000);
    expectVerdictStood(r);
    expectReasons(r, ['rows_missing']);
  });

  it('a count above the read cap (2,000) cannot be met: the run ends within the bound with rows_missing', async () => {
    const r = await run(tables({ count: 2001, utterances: 3 }));
    expect(r.total).toBeLessThanOrEqual(20_000);
    expectVerdictStood(r);
    expectReasons(r, ['rows_missing']);
  });

  it('a count equal to the read cap is still polled (it can be met)', async () => {
    const r = await run(tables({ count: 2000, utterances: 3 }));
    expect(r.sleeps).toEqual(Array(10).fill(2000));
    expectReasons(r, ['rows_missing']);
  });

  it('the utterance read asks for the two exclusion columns only (never the text), this session, at most 2,000 rows', async () => {
    let scripted: Scripted | undefined;
    await run(tables({ count: 1, utterances: 1 }), (db) => { scripted = script(db, UTTERANCES, always('ok')); });
    // A0 P5 (0224): plus `episode_id`, for the per-kind held cap.
    expect(scripted!.selects).toEqual(['speaker,transcript_turn_index,episode_id']);
    expect(scripted!.limits).toEqual([2000]);
    expect(scripted!.eqs).toEqual([['session_id', SESSION_ID]]);
  });

  it('the worst case (utterances fail three times, then come back short; interventions always fail) stays within about 24 s', async () => {
    const r = await run(tables({ count: 9, utterances: 2 }), (db) => {
      script(db, UTTERANCES, firstThen('error', 3));
      script(db, INTERVENTIONS, always('error'));
    });
    expect(r.sleeps).toEqual([500, 1000, 2000, ...Array(10).fill(2000)]);
    expect(r.total).toBeLessThanOrEqual(WORST_CASE_MS);
    expectVerdictStood(r);
    expectReasons(r, ['read_failed', 'rows_missing']);
  });
});

describe('rows with no count, and counts that say nothing is missing', () => {
  it('rows exist and the facts carry no count: count_unknown, no wait at all', async () => {
    const r = await run(tables({ utterances: 4 }));
    expect(r.sleeps).toEqual([]);
    expectVerdictStood(r);
    expectReasons(r, ['count_unknown']);
  });

  it('rows exist and the facts are missing entirely: count_unknown', async () => {
    const t = tables({ utterances: 1 });
    t.r1_admin_log = t.r1_admin_log!.filter((row) => row.event_type !== 'session_facts');
    const r = await run(t);
    expect(r.sleeps).toEqual([]);
    expect(r.row.raw.r1.integrity_exclusion?.reasons).toContain('count_unknown');
  });

  for (const bad of ['3', -1, 1.5, null, { n: 3 }]) {
    it(`a malformed count (${JSON.stringify(bad)}) is no count: rows give count_unknown, never a throw`, async () => {
      const r = await run(tables({ count: bad, utterances: 2 }));
      expect(r.sleeps).toEqual([]);
      expectVerdictStood(r);
      expectReasons(r, ['count_unknown']);
    });
  }

  it('a malformed count with no rows: nothing missing, no field', async () => {
    const r = await run(tables({ count: 'many' }));
    expectReasons(r, null);
  });

  it('count 0 and no rows: no wait, no field', async () => {
    const r = await run(tables({ count: 0 }));
    expect(r.sleeps).toEqual([]);
    expectReasons(r, null);
  });

  it('more rows than the count: nothing missing, no wait, no field', async () => {
    const r = await run(tables({ count: 2, utterances: 5 }));
    expect(r.sleeps).toEqual([]);
    expectReasons(r, null);
  });

  it('read_failed on interventions and count_unknown on utterances are both recorded, in that order', async () => {
    const r = await run(tables({ utterances: 1 }), (db) => { script(db, INTERVENTIONS, always('error')); });
    expectReasons(r, ['read_failed', 'count_unknown']);
  });
});

describe('the placeholders carry the warning too (a human_review outcome that is NOT caused by integrity)', () => {
  it('too little role-play (below the floor): the placeholder records read_failed', async () => {
    const keep = new Set(turns.filter((row) => row.speaker === 'candidate' && row.phase === 'roleplay').slice(0, 2).map((row) => row.turn_index));
    const few = turns.filter((row) => !(row.speaker === 'candidate' && row.phase === 'roleplay' && !keep.has(row.turn_index)));
    const db = createFakeDb(tables({ turnRows: few }), happyRpc());
    script(db, INTERVENTIONS, always('reject'));
    const sleep = vi.fn(async (_ms: number) => undefined);
    const result = await runR1Assessment(SESSION_ID, { client: db.client, infer: infer(), now: () => NOW, finalAttempt: true, sleep });
    expect(result.recommendation).toBe('human_review');
    const row = db.tables.assessments![0]!;
    expect(row.raw.r1.outcome).toBe('too_little_roleplay');
    expect(row.raw.r1.integrity_exclusion).toEqual({ complete: false, reasons: ['read_failed'] });
  });

  it('the same placeholder without an integrity problem has no field', async () => {
    const keep = new Set(turns.filter((row) => row.speaker === 'candidate' && row.phase === 'roleplay').slice(0, 2).map((row) => row.turn_index));
    const few = turns.filter((row) => !(row.speaker === 'candidate' && row.phase === 'roleplay' && !keep.has(row.turn_index)));
    const db = createFakeDb(tables({ turnRows: few }), happyRpc());
    await runR1Assessment(SESSION_ID, { client: db.client, infer: infer(), now: () => NOW, sleep: async () => undefined });
    expect(db.tables.assessments![0]!.raw.r1).not.toHaveProperty('integrity_exclusion');
  });
});

describe('the queue: an integrity read never fails the job, so it is never dead-lettered for it', () => {
  const job = (attempts: number): QueueJob<unknown> => ({
    id: 'job-1', name: 'r1.assessment', payload: { session_id: SESSION_ID }, status: 'active',
    attempts, maxAttempts: 5, priority: 0, scheduledAt: NOW.toISOString(), createdAt: NOW.toISOString(),
  });

  for (const attempts of [1, 5]) {
    it(`attempt ${attempts} of 5: both reads fail forever, ${attempts < 5 ? 'the attempt fails for a retry (main\'s code, review S1)' : 'the handler completes the job (no throw, no deferral)'}`, async () => {
      const db = createFakeDb(tables({ count: 4, utterances: 1 }), happyRpc());
      script(db, INTERVENTIONS, always('error'));
      script(db, UTTERANCES, always('throw'));
      const onFinalDeferral = vi.fn();
      const sleeps: number[] = [];
      const handler = createR1AssessmentHandler({
        client: db.client as never,
        infer: infer(),
        onFinalDeferral,
        run: (sessionId, options) => runR1Assessment(sessionId, {
          ...options, now: () => NOW, sleep: async (ms: number) => { sleeps.push(ms); },
        }),
      });
      // Review S1 (2026-12-17): as on main, a NON-final attempt fails with r1_integrity_read_error so the
      // queue retries it later; only the final attempt scores with read_failed.
      if (attempts < 5) {
        await expect(handler(job(attempts))).rejects.toThrow('r1_integrity_read_error');
        expect(onFinalDeferral).not.toHaveBeenCalled();
        expect(sleeps).toEqual([500, 1000, 2000]);
        expect(db.tables.assessments ?? []).toEqual([]);
        return;
      }
      await expect(handler(job(attempts))).resolves.toBeUndefined();
      expect(onFinalDeferral).not.toHaveBeenCalled();
      expect(sleeps).toEqual([500, 1000, 2000]);
      expect(db.tables.assessments).toHaveLength(1);
      expect(db.tables.assessments![0]!.recommendation).toBe('advance');
      expect(db.tables.assessments![0]!.raw.r1.integrity_exclusion).toEqual({ complete: false, reasons: ['read_failed'] });
    });
  }

  it('the PRODUCTION wait (no sleep injected) is a real timer bounded at 3.5 s for a failed read', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout'] });
    const db = createFakeDb(tables(), happyRpc());
    script(db, INTERVENTIONS, always('error'));
    const handler = createR1AssessmentHandler({
      client: db.client as never,
      infer: infer(),
      run: (sessionId, options) => runR1Assessment(sessionId, { ...options, now: () => NOW }),
    });
    let settled = false;
    const done = handler(job(5)).then(() => { settled = true; });
    await vi.advanceTimersByTimeAsync(3499);
    expect(settled).toBe(false);
    await vi.advanceTimersByTimeAsync(1);
    await done;
    expect(settled).toBe(true);
    expect(db.tables.assessments![0]!.raw.r1.integrity_exclusion).toEqual({ complete: false, reasons: ['read_failed'] });
  });

  it('the PRODUCTION wait for rows that never arrive ends at 20 s of timers', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout'] });
    const db = createFakeDb(tables({ count: 3 }), happyRpc());
    const handler = createR1AssessmentHandler({
      client: db.client as never,
      infer: infer(),
      run: (sessionId, options) => runR1Assessment(sessionId, { ...options, now: () => NOW }),
    });
    let settled = false;
    const done = handler(job(5)).then(() => { settled = true; });
    await vi.advanceTimersByTimeAsync(19_999);
    expect(settled).toBe(false);
    await vi.advanceTimersByTimeAsync(1);
    await done;
    expect(settled).toBe(true);
    expect(db.tables.assessments![0]!.raw.r1.integrity_exclusion).toEqual({ complete: false, reasons: ['rows_missing'] });
  });
});

describe('a read that never answers', () => {
  // FINDING (no timeout): readIntegrityRows awaits the PostgREST query with no time bound, and the
  // shared Supabase client (lib/supabase.ts) sets no fetch timeout. A read that hangs (a half-open
  // connection) therefore hangs the whole run, past the brief's "about 24 s" worst case, until the
  // queue lease expires and the job is reclaimed; on the last attempt that is a dead letter
  // (`lease_expired_attempts_exhausted`) caused by an integrity read. Expected to FAIL until a bound
  // is added; when it passes, drop `.fails`.
  it('a hanging interventions read still lets the run finish within the bound (FINDING: there is no timeout)', async () => {
    const db = createFakeDb(tables(), happyRpc());
    script(db, INTERVENTIONS, always('hang'));
    const runPromise = runR1Assessment(SESSION_ID, {
      client: db.client, infer: infer(), now: () => NOW, finalAttempt: true, sleep: async () => undefined,
    }).then(() => 'settled' as const, () => 'rejected' as const);
    const outcome = await Promise.race([runPromise, new Promise<'hung'>((resolve) => { setTimeout(() => resolve('hung'), 1500); })]);
    expect(outcome).toBe('settled');
  });

  it('a hanging utterance re-read during the poll still lets the run finish (FINDING: there is no timeout)', async () => {
    const db = createFakeDb(tables({ count: 3, utterances: 1 }), happyRpc());
    script(db, UTTERANCES, (read) => (read === 1 ? 'ok' : 'hang'));
    const runPromise = runR1Assessment(SESSION_ID, {
      client: db.client, infer: infer(), now: () => NOW, finalAttempt: true, sleep: async () => undefined,
    }).then(() => 'settled' as const, () => 'rejected' as const);
    const outcome = await Promise.race([runPromise, new Promise<'hung'>((resolve) => { setTimeout(() => resolve('hung'), 1500); })]);
    expect(outcome).toBe('settled');
  });
});
