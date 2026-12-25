/**
 * No time pressure (orchestrator rulings 2026-12-25, R2.4; design notime v1 A21, 4.11; attack M4;
 * R5 (i)): the structured scorer reads the WHOLE transcript of a long interview.
 *
 *   - PostgREST answers at most 1000 rows per request (`app/supabase/config.toml` max_rows = 1000;
 *     the double below enforces it on every transcript and admin-log request, whatever range or limit
 *     is asked). A 60-minute interview can pass 1000 transcript rows;
 *   - the scoring transcript read pages through every row: a topic answered at row 1500 or later
 *     reaches the scoring model;
 *   - the read has a fail-closed ceiling: a transcript that never ends is not scored at all (no model
 *     call, no verdict), the reader stops by itself, and a cut transcript is never scored;
 *   - the admin-log read is paged the same way and no longer drops the NEWEST events.
 *
 * Which tests wait for the new API (fail on main 8b6f4fee8, by design): every test whose name starts
 * with "NEW:". Every other test states a rule that holds today and must keep holding.
 *
 * ═════════════════════════════════════════════════════════════════════════════════════════════
 *  ASSUMED NAMES AND SHAPES
 *
 *  T1. `runR1Assessment(sessionId, {client, infer, now, sleep})` as in the S7 scoring tests
 *      (r1-structured-scoring-split.test.ts A1).
 *  T2. Paging is by `.range(from, to)` or by keyset (`.gt` / `.gte` on `turn_index`) ordered by
 *      `turn_index` ascending; a `count: 'exact'` probe is answered with a huge count. Both kinds are
 *      honoured by the doubles here.
 *  T3. The ceiling is at most 100 requests of 1000 rows (the design suggests 5 pages). Failing closed
 *      may throw (the job fails) or store a placeholder; either way no model call and no verdict.
 *  T4. "The newest event is kept" is observed at the read: the newest admin-log row (by created_at)
 *      is among the rows the scorer's admin-log reads returned.
 * ═════════════════════════════════════════════════════════════════════════════════════════════
 */
import { afterEach, describe, expect, it, vi } from 'vitest';
import { runR1Assessment } from '../services/r1-assessment.js';
import { resetR1DeepseekRunnerForTests } from '../lib/r1/deepseek-runner.js';
import {
  SESSION_ID, comp, createFakeModel, noSleep, scorecardFor, scriptWith, structuredSession,
  type FakeModel, type Row, type StructuredWorld, type Turn,
} from './support/r1-structured-scoring-world.js';

const PAGE = 1000;
const FIRST = comp('ntfirst', 'probing');
const LAST = comp('ntlast', 'probing');

type Client = StructuredWorld['db']['client'];

function run(world: StructuredWorld, model: FakeModel, client: Client) {
  return runR1Assessment(SESSION_ID, {
    client, infer: model.infer, now: model.now, sleep: noSleep,
  } as Parameters<typeof runR1Assessment>[1]);
}

/** A completed interview whose two scored topics come after `openingLines` extra Lexy lines. */
function longInterview(openingLines: number): StructuredWorld {
  return structuredSession({
    script: scriptWith({ sections: [{ name: 'ntsec', topics: [FIRST, LAST] }], closing: [] }),
    scorecard: scorecardFor([FIRST.id, LAST.id]),
    extraBotTurns: Array.from({ length: openingLines }, (_, i) => ({ phase: 'opening' as const, text: `Lexy opening remark ${i + 1} of the long call.` })),
  });
}

interface ReadLog { table: string; rows: Row[] }

/**
 * The world's client with PostgREST's row cap on `transcript_turns` and `r1_admin_log`: every request
 * answers at most 1000 rows (after its own range / limit / filters), and every answer is logged.
 */
function cappedClient(world: StructuredWorld, log: ReadLog[]): Client {
  const base = world.db.client;
  const wrap = (inner: any, table: string): any => {
    const proxy: any = new Proxy(inner, {
      get(target, prop) {
        if (prop === 'then') {
          return (resolve: (v: unknown) => unknown, reject?: (e: unknown) => unknown) => target.then((result: { data: unknown; error: unknown }) => {
            const data = Array.isArray(result.data) ? result.data.slice(0, PAGE) : result.data;
            log.push({ table, rows: Array.isArray(data) ? (data as Row[]) : [] });
            return resolve({ ...result, data });
          }, reject);
        }
        const value = target[prop];
        if (typeof value !== 'function') return value;
        return (...args: unknown[]) => {
          const out = value.apply(target, args);
          return out === target ? proxy : out;
        };
      },
    });
    return proxy;
  };
  return {
    rpc: base.rpc,
    from: (table: string) => {
      const inner = base.from(table);
      return table === 'transcript_turns' || table === 'r1_admin_log' ? wrap(inner, table) : inner;
    },
  };
}

/**
 * The world's client with a transcript that never ends: the interview's own turns, then Lexy filler
 * lines forever, served 1000 rows per request at most. Stops answering (with an error) after 100
 * requests and says so in `state.hitStop`, so a reader without a ceiling fails this test instead of
 * hanging.
 */
function endlessClient(world: StructuredWorld, state: { calls: number; hitStop: boolean }): Client {
  const base = world.db.client;
  const turns = world.turns as Turn[];
  turns.forEach((turn, i) => expect(turn.turn_index).toBe(i + 1));
  const rowAt = (i: number): Row => (i < turns.length
    ? { ...turns[i] }
    : { session_id: SESSION_ID, turn_index: i + 1, speaker: 'bot', text: `Lexy filler line ${i + 1}.`, phase: 'closing', interrupted: false, is_gate: false });
  const transcript = (): any => {
    let rangeFrom = 0;
    let rangeTo: number | null = null;
    let limit: number | null = null;
    let after = 0;
    let countAsked = false;
    let head = false;
    const q: any = new Proxy({}, {
      get(_target, prop) {
        if (typeof prop === 'symbol' || prop === 'catch' || prop === 'finally') return undefined;
        if (prop === 'then') {
          return (resolve: (v: unknown) => unknown, reject?: (e: unknown) => unknown) => {
            state.calls += 1;
            if (state.calls > 100) {
              state.hitStop = true;
              return Promise.resolve({ data: null, error: { message: 'fake: too many transcript requests' } }).then(resolve, reject);
            }
            const start = Math.max(0, after) + rangeFrom;
            const size = Math.max(0, Math.min(PAGE, rangeTo !== null ? rangeTo - rangeFrom + 1 : (limit ?? PAGE)));
            const data = head ? null : Array.from({ length: size }, (_, k) => rowAt(start + k));
            return Promise.resolve({ data, error: null, ...(countAsked ? { count: 10_000_000 } : {}) }).then(resolve, reject);
          };
        }
        if (prop === 'select') return (_cols?: string, opts?: { count?: string; head?: boolean }) => { countAsked = opts?.count !== undefined; head = opts?.head === true; return q; };
        if (prop === 'range') return (from: number, to: number) => { rangeFrom = from; rangeTo = to; return q; };
        if (prop === 'limit') return (n: number) => { limit = n; return q; };
        if (prop === 'gt') return (key: string, value: unknown) => { if (key === 'turn_index') after = Number(value); return q; };
        if (prop === 'gte') return (key: string, value: unknown) => { if (key === 'turn_index') after = Number(value) - 1; return q; };
        if (prop === 'maybeSingle' || prop === 'single') return async () => ({ data: rowAt(after + rangeFrom), error: null });
        return () => q;
      },
    });
    return q;
  };
  return { rpc: base.rpc, from: (table: string) => (table === 'transcript_turns' ? transcript() : base.from(table)) };
}

const verdicts = (world: StructuredWorld) => world.db.rpcCalls
  .filter((c) => c.fn === 'r1_apply_status_effect' && c.args.p_recommendation !== 'human_review');

afterEach(() => {
  vi.restoreAllMocks();
  delete process.env.DEEPSEEK_API_KEY;
  resetR1DeepseekRunnerForTests();
});

describe('a short interview is scored as today', () => {
  it('both answers reach the model when the whole transcript fits one page', async () => {
    const world = longInterview(10);
    const model = createFakeModel(world);
    const log: ReadLog[] = [];
    await run(world, model, cappedClient(world, log));
    const prompts = model.calls.map((c) => c.prompt).join('\n');
    for (const id of [FIRST.id, LAST.id]) expect(prompts).toContain(world.topicTurns.get(id)!.answerTexts[0]!);
  });
});

describe('the scoring transcript read pages past 1000 rows (R2.4, attack M4)', () => {
  it('NEW: a topic answered at row 1500 or later reaches the scoring model', async () => {
    const world = longInterview(1500);
    const lastAnswer = world.topicTurns.get(LAST.id)!.answers[0]!;
    expect(world.turns.length).toBeGreaterThan(1500);
    expect(lastAnswer).toBeGreaterThanOrEqual(1500);
    const model = createFakeModel(world);
    const log: ReadLog[] = [];
    await run(world, model, cappedClient(world, log));

    const transcriptReads = log.filter((r) => r.table === 'transcript_turns');
    for (const read of transcriptReads) expect(read.rows.length).toBeLessThanOrEqual(PAGE);
    const seen = new Set(transcriptReads.flatMap((r) => r.rows.map((row) => row.turn_index)));
    expect(seen.has(lastAnswer), `row ${lastAnswer} was never read`).toBe(true);
    expect(seen.size).toBe(world.turns.length);

    const prompts = model.calls.map((c) => c.prompt).join('\n');
    expect(prompts).toContain(world.topicTurns.get(LAST.id)!.answerTexts[0]!);
    expect(prompts).toContain(world.topicTurns.get(FIRST.id)!.answerTexts[0]!);
  });

  it('NEW: a transcript that never ends is not scored: no model call, no verdict, and the reader stops by itself', async () => {
    const world = longInterview(4);
    const model = createFakeModel(world);
    const state = { calls: 0, hitStop: false };
    const outcome = await run(world, model, endlessClient(world, state)).then(
      (value) => ({ ok: true as const, value }),
      (error: unknown) => ({ ok: false as const, error }),
    );
    expect(state.hitStop, 'the reader had no ceiling: it was stopped by the test double').toBe(false);
    expect(state.calls).toBeGreaterThan(1);
    expect(model.calls).toEqual([]);
    expect(verdicts(world)).toEqual([]);
    if (outcome.ok) expect((outcome.value as Row | null)?.recommendation ?? 'human_review').toBe('human_review');
  });
});

describe('the admin-log read keeps the newest events (R2.4)', () => {
  it('NEW: with 2500 admin-log events the newest one is read', async () => {
    const world = longInterview(4);
    const start = Date.parse('2026-12-23T10:00:00.000Z');
    world.tables.r1_admin_log = Array.from({ length: 2500 }, (_, i) => ({
      session_id: SESSION_ID, event_type: i === 2499 ? 'notime_newest' : 'notime_filler', turn_index: null, family_id: null,
      payload: { n: i }, created_at: new Date(start + i * 1000).toISOString(),
    }));
    const newest = world.tables.r1_admin_log[2499]!;
    const model = createFakeModel(world);
    const log: ReadLog[] = [];
    await run(world, model, cappedClient(world, log));
    const adminReads = log.filter((r) => r.table === 'r1_admin_log');
    expect(adminReads.length).toBeGreaterThan(0);
    for (const read of adminReads) expect(read.rows.length).toBeLessThanOrEqual(PAGE);
    const read = adminReads.flatMap((r) => r.rows);
    expect(read.some((row) => row.created_at === newest.created_at && row.event_type === 'notime_newest'), 'the newest admin-log event was dropped').toBe(true);
    expect(model.calls.length).toBeGreaterThan(0);
  });
});
