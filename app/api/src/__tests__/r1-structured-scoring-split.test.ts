/**
 * Slice S7 (structured Lexy bots): how the after-call scoring is split into model calls, how many calls
 * it makes, that it stays inside the job lease, and that it runs on R1's runner with its OWN breaker
 * (design v3 6.4 "Split calls" and "Runs, failures, time bound"; decisions-3 V2-M5; 9.1 S7 "Split" and
 * "Breaker").
 *
 * The largest allowed bot: 30 topics, 8 sections, every topic Deep. A fake model records every prompt
 * with the test clock and the calls in flight.
 */
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { runR1Assessment } from '../services/r1-assessment.js';
import { createR1Infer, resetR1DeepseekRunnerForTests } from '../lib/r1/deepseek-runner.js';
import {
  NOW, SESSION_ID,
  answerText, comp, createFakeModel, mustHave, noSleep, scorecardFor, scriptWith, structuredSession,
  type FakeModel, type SessionSpec, type StructuredWorld, type TopicJson,
} from './support/r1-structured-scoring-world.js';

// ─────────────────────────────────────────────────────────────────────────────────────────────────
// ASSUMPTIONS (names and shapes the design does not fix; align them here in one edit)
//  A1. `runR1Assessment(sessionId, {client, infer, now, sleep})` scores a pinned round; the structured
//      path reads its clock from `options.now` (the time budget) and calls `options.infer` once per
//      model call (call, repair or retry).
//  A2. The model answer is `{ topics: [{topic_id, level, criteria, evidence, rationale}] }`; a part's
//      prompt names the ids of exactly its topics.
//  A3. The time-budget failure is thrown with the code `r1_structured_time_budget` (6.4), which
//      `r1ErrorCode` keeps as the job's error message.
//  A4. `lib/r1/structured/scoring-runner.ts` exports `createR1StructuredInfer(runner?)` (the `infer`
//      boundary, like `createR1Infer`) and `R1_STRUCTURED_BREAKER_FAILURE_THRESHOLD` (9) and
//      `R1_STRUCTURED_SCORER_TIMEOUT_MS` (120 000); loaded at run time so this file type-checks before
//      the module exists.
//  A5. A topic whose span alone is over the cap is flagged `window_trimmed` somewhere in its
//      `metric_results` entry (`metricKey` = topic id).
// ─────────────────────────────────────────────────────────────────────────────────────────────────

interface AssumedScoringRunnerModule {
  createR1StructuredInfer: (runner?: unknown) => (prompt: string) => Promise<unknown>;
  R1_STRUCTURED_BREAKER_FAILURE_THRESHOLD: number;
  R1_STRUCTURED_SCORER_TIMEOUT_MS: number;
}
const SCORING_RUNNER = '../lib/r1/structured/scoring-runner.js';
async function scoringRunner(): Promise<AssumedScoringRunnerModule> {
  const specifier: string = SCORING_RUNNER;
  return (await import(/* @vite-ignore */ specifier)) as AssumedScoringRunnerModule;
}
const TIME_BUDGET_CODE = 'r1_structured_time_budget';

/** Design numbers (6.4). */
const PART_TOPICS = 4;
const PART_CHARS = 16_000;
const RUNS = 3;
const IN_FLIGHT = 4;
const STOP_STARTING_MS = 2700 * 1000;

const here = path.dirname(fileURLToPath(import.meta.url));
const src = path.resolve(here, '..');

function run(world: StructuredWorld, model: FakeModel, over: Record<string, unknown> = {}) {
  return runR1Assessment(SESSION_ID, {
    client: world.db.client, infer: model.infer, now: model.now, sleep: noSleep, ...over,
  } as Parameters<typeof runR1Assessment>[1]);
}

/** The largest bot of release 1: 30 Deep competency topics over 8 sections (4,4,4,4,4,4,3,3), no check, no closing topic. */
function maxBot(answerChars = 1300): { spec: SessionSpec; topics: TopicJson[] } {
  const sizes = [4, 4, 4, 4, 4, 4, 3, 3];
  const topics: TopicJson[] = [];
  const sections = sizes.map((size, s) => {
    const list = Array.from({ length: size }, (_, i) => comp(`m${s}x${i}`, 'deep_dive'));
    topics.push(...list);
    return { name: `sec${s}`, topics: list };
  });
  const plans = Object.fromEntries(topics.map((t) => [t.id, {
    answers: [answerText(t.id, 1, answerChars), answerText(t.id, 2, answerChars)],
    followUp: `Could you say more about ${t.id.slice(2)} and what you would change?`,
  }]));
  return {
    topics,
    spec: { script: scriptWith({ sections, closing: [] }), scorecard: scorecardFor(topics.map((t) => t.id)), plans },
  };
}

/** Characters of transcript a prompt carries: every turn whose text appears in it. */
function transcriptChars(world: StructuredWorld, prompt: string): number {
  return world.turns.filter((turn) => turn.text.length > 0 && prompt.includes(turn.text)).reduce((sum, turn) => sum + turn.text.length, 0);
}

const maxTurnChars = (world: StructuredWorld) => Math.max(...world.turns.map((turn) => turn.text.length));

afterEach(() => {
  vi.restoreAllMocks();
  delete process.env.DEEPSEEK_API_KEY;
  resetR1DeepseekRunnerForTests();
});

describe('split calls for the largest allowed bot (30 topics, 8 sections, Deep)', () => {
  it('no call carries more than 4 topics or more than the transcript cap (plus 2 context turns each side)', async () => {
    const { spec } = maxBot();
    const world = structuredSession(spec);
    const model = createFakeModel(world, () => ({}), { callMs: 30_000 });
    await run(world, model);
    expect(model.calls.length).toBeGreaterThan(0);
    const contextAllowance = 4 * maxTurnChars(world);
    for (const call of model.calls) {
      expect(call.topicIds.length).toBeGreaterThanOrEqual(1);
      expect(call.topicIds.length).toBeLessThanOrEqual(PART_TOPICS);
      expect(transcriptChars(world, call.prompt)).toBeLessThanOrEqual(PART_CHARS + contextAllowance);
    }
  });

  it('makes exactly 8 parts x 3 runs = 24 calls when every call answers, and rates every topic in exactly one part', async () => {
    const { spec, topics } = maxBot();
    const world = structuredSession(spec);
    const model = createFakeModel(world, () => ({}), { callMs: 30_000 });
    await run(world, model);
    const parts = new Set(model.calls.map((c) => c.partKey));
    expect(parts.size).toBe(8);
    expect(model.calls).toHaveLength(8 * RUNS);
    for (const t of topics) {
      expect(model.calls.filter((c) => c.topicIds.includes(t.id)), t.id).toHaveLength(RUNS);
      expect(new Set(model.calls.filter((c) => c.topicIds.includes(t.id)).map((c) => c.partKey)).size).toBe(1);
    }
  });

  it('packs topics in script order: each part is a run of consecutive topics', async () => {
    const { spec, topics } = maxBot();
    const world = structuredSession(spec);
    const model = createFakeModel(world, () => ({}), { callMs: 30_000 });
    await run(world, model);
    const order = new Map(topics.map((t, i) => [t.id, i]));
    for (const call of model.calls) {
      const positions = call.topicIds.map((id) => order.get(id)!).sort((a, b) => a - b);
      expect(positions[positions.length - 1]! - positions[0]!).toBe(positions.length - 1);
    }
  });

  it('runs run 0 for every part before any run 1 or 2, with at most 4 calls in flight', async () => {
    const { spec } = maxBot();
    const world = structuredSession(spec);
    const model = createFakeModel(world, () => ({}), { callMs: 30_000, yieldTicks: 6 });
    await run(world, model);
    expect(new Set(model.calls.slice(0, 8).map((c) => c.partKey)).size).toBe(8);
    expect(model.maxInFlight()).toBeGreaterThanOrEqual(1);
    expect(model.maxInFlight()).toBeLessThanOrEqual(IN_FLIGHT);
  });

  it('a typical job (calls well under a minute) finishes inside the 2700 s budget and stores its result', async () => {
    const { spec } = maxBot();
    const world = structuredSession(spec);
    const model = createFakeModel(world, () => ({}), { callMs: 30_000 });
    await run(world, model);
    expect(model.now().getTime() - NOW.getTime()).toBeLessThan(STOP_STARTING_MS);
    expect(world.tables.assessments).toHaveLength(1);
  });

  it('never starts a call at or after 2700 s; it throws r1_structured_time_budget and stores nothing', async () => {
    const { spec } = maxBot();
    const world = structuredSession(spec);
    // Each call takes 10 minutes of the job's clock: the budget runs out long before 24 calls.
    const model = createFakeModel(world, () => ({}), { callMs: 600_000 });
    await expect(run(world, model)).rejects.toThrow(TIME_BUDGET_CODE);
    expect(model.calls.length).toBeGreaterThan(0);
    expect(model.calls.length).toBeLessThan(8 * RUNS);
    for (const call of model.calls) expect(call.startedAtMs - NOW.getTime()).toBeLessThan(STOP_STARTING_MS);
    expect(world.tables.assessments).toEqual([]);
    expect(world.db.rpcCalls).toEqual([]);
  });

  it('the worst case the design states fits the lease: 8 parts x 3 runs x 4 calls x 120 s / 4 = 2880 s < 3600 s', () => {
    const parts = Math.ceil(30 / PART_TOPICS);
    expect(parts).toBe(8);
    expect((parts * RUNS * 4 * 120) / IN_FLIGHT).toBe(2880);
    expect(2880).toBeLessThan(3600);
    expect(2700).toBeLessThan(2880);
  });
});

describe('split calls: the cases the cap exists for', () => {
  it('one section of 8 Deep topics is scored in at least 2 parts', async () => {
    const topics = ['d1', 'd2', 'd3', 'd4', 'd5', 'd6', 'd7', 'd8'].map((n) => comp(n, 'deep_dive'));
    const world = structuredSession({
      script: scriptWith({ sections: [{ name: 'one', topics }] }),
      scorecard: scorecardFor(topics.map((t) => t.id)),
    });
    const model = createFakeModel(world);
    await run(world, model);
    expect(new Set(model.calls.map((c) => c.partKey)).size).toBeGreaterThanOrEqual(2);
    for (const call of model.calls) expect(call.topicIds.length).toBeLessThanOrEqual(PART_TOPICS);
  });

  it('four long topics that together pass 16 000 characters are split even though they are only 4', async () => {
    const topics = ['w1', 'w2', 'w3', 'w4'].map((n) => comp(n, 'deep_dive'));
    const world = structuredSession({
      script: scriptWith({ sections: [{ name: 'one', topics }] }),
      scorecard: scorecardFor(topics.map((t) => t.id)),
      plans: Object.fromEntries(topics.map((t) => [t.id, {
        answers: [answerText(t.id, 1, 2500), answerText(t.id, 2, 2500)],
        followUp: `Tell me more about ${t.id.slice(2)} please?`,
      }])),
    });
    const model = createFakeModel(world);
    await run(world, model);
    expect(new Set(model.calls.map((c) => c.partKey)).size).toBeGreaterThanOrEqual(2);
    const allowance = 4 * maxTurnChars(world);
    for (const call of model.calls) expect(transcriptChars(world, call.prompt)).toBeLessThanOrEqual(PART_CHARS + allowance);
  });

  it('a single topic whose span alone passes the cap is its own part, keeps its first ask and answer and the newest turns, and is flagged window_trimmed', async () => {
    const long = comp('long1', 'deep_dive');
    const other = comp('short1', 'deep_dive');
    const answers = Array.from({ length: 10 }, (_, k) => answerText(long.id, k + 1, 2500));
    const world = structuredSession({
      script: scriptWith({ sections: [{ name: 'one', topics: [long, other] }] }),
      scorecard: scorecardFor([long.id, other.id]),
      plans: { [long.id]: { answers, followUp: 'And what happened after that, in detail?' } },
    });
    const model = createFakeModel(world);
    await run(world, model);
    const longCalls = model.calls.filter((c) => c.topicIds.includes(long.id));
    expect(longCalls.length).toBeGreaterThan(0);
    const allowance = 4 * maxTurnChars(world);
    for (const call of longCalls) {
      expect(call.topicIds).toEqual([long.id]);
      expect(call.prompt).toContain(answers[0]!.slice(0, 60));
      expect(call.prompt).toContain(answers[answers.length - 1]!.slice(0, 60));
      expect(answers.filter((a) => call.prompt.includes(a.slice(0, 60))).length).toBeLessThan(answers.length);
      expect(transcriptChars(world, call.prompt)).toBeLessThanOrEqual(PART_CHARS + allowance);
    }
    const row = world.tables.assessments![0]!;
    const entry = (row.metric_results as Array<Record<string, unknown>>).find((m) => m.metricKey === long.id);
    expect(JSON.stringify(entry)).toContain('window_trimmed');
  });

  it('must-have checks and main-interview topics are packed separately (never in one part)', async () => {
    const checks = [mustHave('q1'), mustHave('q2')];
    const core = [comp('p1'), comp('p2')];
    const world = structuredSession({
      script: scriptWith({ checks, sections: [{ name: 'one', topics: core }] }),
      scorecard: scorecardFor(core.map((t) => t.id)),
    });
    const model = createFakeModel(world);
    await run(world, model);
    const checkIds = new Set(checks.map((t) => t.id));
    for (const call of model.calls) {
      const kinds = new Set(call.topicIds.map((id) => checkIds.has(id)));
      expect(kinds.size).toBe(1);
    }
    const scored = new Set(model.calls.flatMap((c) => c.topicIds));
    for (const t of [...checks, ...core]) expect(scored.has(t.id), t.id).toBe(true);
  });
});

describe('runner and breaker: R1 own runner, structured own breaker, never phone or default runners', () => {
  const S7_FILES = ['assessment.ts', 'scorer.ts', 'scoring-runner.ts', 'prompt.ts', 'evidence.ts', 'transcript.ts', 'review.ts'];
  const read = (file: string) => readFileSync(path.join(src, 'lib/r1/structured', file), 'utf8');

  it('the structured scoring runner is built on createR1DeepseekRunner with a fresh CircuitBreaker', () => {
    const text = read('scoring-runner.ts');
    expect(text).toMatch(/createR1DeepseekRunner/);
    expect(text).toMatch(/new\s+CircuitBreaker\s*\(/);
    // Not the role-play scorer's shared runner (its breaker) and not the default exports.
    expect(text).not.toMatch(/getR1DeepseekRunner\s*\(/);
    expect(text).not.toMatch(/\brunDeepseek(JSON)?(WithProvenance)?\s*\(/);
  });

  it.each(S7_FILES)('%s imports no phone scorer, phone prompt, phone evidence or default DeepSeek runner', (file) => {
    const text = read(file);
    const imports = [...text.matchAll(/from\s+['"]([^'"]+)['"]/g)].map((m) => m[1]!);
    for (const spec of imports) {
      expect(spec, `${file} imports ${spec}`).not.toMatch(/scorecards\/(prompt|scorer|evidence|integrity|phone-policy|phone-bundle)\.js$/);
      expect(spec, `${file} imports ${spec}`).not.toMatch(/services\/assessment\.js$/);
      expect(spec, `${file} imports ${spec}`).not.toMatch(/(^|\/)phone[^/]*\.js$/);
      expect(spec, `${file} imports ${spec}`).not.toMatch(/(^|\/)(claude|deepseek)\.js$/);
    }
  });

  it('opens its own breaker at its threshold and leaves the role-play R1 runner closed', async () => {
    const runner = await scoringRunner();
    expect(runner.R1_STRUCTURED_BREAKER_FAILURE_THRESHOLD).toBe(9);
    process.env.DEEPSEEK_API_KEY = 'test-key-not-real';
    const failing = vi.spyOn(globalThis, 'fetch').mockImplementation(async () => new Response('boom', { status: 503 }));
    const structuredInfer = runner.createR1StructuredInfer();
    for (let i = 0; i < runner.R1_STRUCTURED_BREAKER_FAILURE_THRESHOLD + 3; i += 1) {
      await expect(structuredInfer('prompt')).rejects.toBeTruthy();
    }
    // The structured breaker opened at its threshold: no further request reached the provider.
    expect(failing.mock.calls.length).toBe(runner.R1_STRUCTURED_BREAKER_FAILURE_THRESHOLD);
    vi.restoreAllMocks();
    const ok = vi.spyOn(globalThis, 'fetch').mockImplementation(async () =>
      new Response(JSON.stringify({ choices: [{ message: { content: '{"results":[]}' } }] }), { status: 200 }));
    // The role-play scorer's runner never saw those failures: it still calls the provider.
    await expect(createR1Infer()('role-play prompt')).resolves.toEqual({ results: [] });
    expect(ok).toHaveBeenCalledTimes(1);
  });

  it('passes the R1 scoring model and a 120 s per-call timeout', async () => {
    const runner = await scoringRunner();
    expect(runner.R1_STRUCTURED_SCORER_TIMEOUT_MS).toBe(120_000);
    const runDeepseekJSONWithProvenance = vi.fn(async () => ({ data: { topics: [] }, requestedModel: 'm' }));
    const infer = runner.createR1StructuredInfer({
      runDeepseek: vi.fn(), runDeepseekJSON: vi.fn(), runDeepseekJSONWithProvenance,
    });
    await expect(infer('p')).resolves.toEqual({ topics: [] });
    expect(runDeepseekJSONWithProvenance).toHaveBeenCalledWith('p', expect.objectContaining({ timeoutMs: 120_000 }));
  });
});
