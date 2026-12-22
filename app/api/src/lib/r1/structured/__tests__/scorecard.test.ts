/**
 * Slice S2 contract tests for `applyScorecard` in `lib/r1/structured/scorecard.ts`
 * (design v3 sections 6.2, 6.4, 6.5, 10.2 decisions 2, 21, 27, 31; 10.3; 9.1 S2).
 * One test per verdict step and per rule, so a failure names the rule.
 *
 * Levels: strong_no 1, no 2, mixed 3, yes 4, strong_yes 5. overall = weightedScoreToOverall(m, 5)
 * = round((m - 1) / 4 * 100). Defaults (6.2.3): equal weights, Select 65, Borderline 45, coverage 60%,
 * strong-no cap on, criteria "At most Borderline".
 */
import { describe, expect, it } from 'vitest';
import * as scorecardModule from '../scorecard.js';
import {
  B, baselineScript, clone, hex64, openMinimal, seeded, tid, topic,
  type Block, type ScorecardCriteriaJson, type ScorecardItemJson, type ScorecardJson, type TopicStatus,
} from './builders.js';

// ---------------------------------------------------------------------------------------------
// BUILDER INTERFACE (names and shapes as reported by the builder; align here in one edit).
// Named by the design: applyScorecard(levels, ledger, scorecard, gate) (6.5), pure.
// Reported interface:
//   - levels: [{topic_id, title?, level?, criteria?: 'met'|'not_met'|'unclear'|null, confirmed?}] for the
//     scored (non-check) topics. `confirmed` is the M5 outcome (every good run said not_met and a quote
//     validated in the topic's span); `criteria: 'not_met'` with `confirmed: false` must count as unclear.
//     A rated criteria topic is given both its criteria value and its level (met 5, not met 1).
//   - ledger: {topics: [{topic_id, status}], gate?: {status, failed_topic_id?, confirmed?}}; a full LedgerV1
//     object is passed (a superset).
//   - gate: {checks: [{topic_id, title?, result: 'met'|'not_met'|'unclear', confirmed?}]}: the review's
//     reading of each must-have check.
//   - result: {outcome: 'verdict'|'too_little_interview', recommendation: 'advance'|'hold'|'reject'|null,
//     overall, weighted_score_5, coverage, reasons: [{code, text, topic_id?}]}.
// ---------------------------------------------------------------------------------------------
interface LevelEntry {
  topic_id: string; title: string; level: number | null;
  criteria: 'met' | 'not_met' | 'unclear' | null; confirmed: boolean;
}
interface ReviewGate { checks: { topic_id: string; title: string; result: 'met' | 'not_met' | 'unclear'; confirmed: boolean }[] }
type ApplyScorecard = (levels: LevelEntry[], ledger: unknown, scorecard: ScorecardJson, gate: ReviewGate) => unknown;
const scorecardExports = scorecardModule as unknown as Record<string, unknown>;
function applyScorecardFn(): ApplyScorecard {
  const fn = scorecardExports.applyScorecard;
  if (typeof fn !== 'function') throw new Error('export "applyScorecard" is missing: align the interface block');
  return fn as ApplyScorecard;
}
type Outcome = 'select' | 'borderline' | 'reject' | 'none';
const VERDICT_WORDS: Record<string, Outcome> = {
  advance: 'select', select: 'select', hold: 'borderline', borderline: 'borderline', reject: 'reject',
};
interface Normalised { outcome: Outcome; overall: number | null; reasons: string[]; codes: string[]; cutShort: boolean; raw: unknown }
function normalise(result: unknown): Normalised {
  const r = (result ?? {}) as Record<string, unknown>;
  const v = r.recommendation ?? r.verdict ?? null;
  let outcome: Outcome = 'none';
  if (v !== null && v !== undefined) {
    const word = VERDICT_WORDS[String(v).toLowerCase()];
    if (!word) throw new Error(`unknown verdict value ${String(v)}`);
    outcome = word;
  }
  const list = Array.isArray(r.reasons) ? (r.reasons as unknown[]) : [];
  const reasons = list.map((x) => (typeof x === 'string' ? x : String((x as { text?: unknown }).text ?? '')));
  const codes = list.map((x) => (typeof x === 'string' ? '' : String((x as { code?: unknown }).code ?? '')));
  const overall = (r.overall as number | null | undefined) ?? null;
  return { outcome, overall, reasons, codes, cutShort: outcome === 'none' && r.outcome === 'too_little_interview', raw: result };
}
// ---------------------------------------------------------------------------------------------

type Level = 1 | 2 | 3 | 4 | 5;
interface T {
  id: string; block: Block; status: TopicStatus; title?: string;
  level?: Level | null; criteria?: 'met' | 'not_met' | 'unclear' | null; confirmed?: boolean;
}
type EndReason = 'completed' | 'time' | 'gate_failed' | 'candidate_end' | 'candidate_left' | 'silence' | 'system';
interface Gate { status: 'not_run' | 'passed' | 'failed'; failed_topic_id: string | null; confirmed: boolean; heard: string | null }
interface Scenario { scorecard: ScorecardJson; topics: T[]; gate?: Gate; end_reason?: EndReason }

const ANSWERED: TopicStatus[] = ['covered', 'partial', 'declined'];

function ledgerOf(s: Scenario) {
  const hasCheck = s.topics.some((t) => t.block === 'qualify');
  const gate: Gate = s.gate ?? { status: hasCheck ? 'passed' : 'not_run', failed_topic_id: null, confirmed: false, heard: null };
  let turn = 0;
  return {
    schema: 1,
    bot_version_id: '00000000-0000-4000-8000-000000000001',
    content_sha: hex64('c'),
    interview_seconds: 1500,
    end_reason: s.end_reason ?? 'completed',
    rated_part_reached: true,
    gate,
    topics: s.topics.map((t) => {
      const answered = ANSWERED.includes(t.status);
      const first = answered ? (turn += 2) : null;
      return {
        topic_id: t.id, block: t.block, status: t.status, question_source: 'typed',
        depth_planned: 'probing', depth_used: 'probing', follow_ups: 0, rewordings: 0, holds: 0,
        first_turn: first, last_turn: first === null ? null : first + 1, seconds: answered ? 120 : 0,
        live_gate: t.block === 'qualify' ? (gate.status === 'failed' && gate.failed_topic_id === t.id ? 'fail' : 'pass') : null,
        flags: [],
      };
    }),
    pacing: { downgrades: 0, skipped_for_time: s.topics.filter((t) => t.status === 'skipped_time').length, effective_minutes: 30 },
  };
}
function levelsOf(s: Scenario): LevelEntry[] {
  return s.topics.filter((t) => t.block !== 'qualify').map((t) => ({
    topic_id: t.id, title: t.title ?? `Topic ${t.id.slice(2)}`,
    level: t.level ?? null, criteria: t.criteria ?? null, confirmed: t.confirmed ?? false,
  }));
}
function reviewGateOf(s: Scenario): ReviewGate {
  return {
    checks: s.topics.filter((t) => t.block === 'qualify').map((t) => ({
      topic_id: t.id, title: t.title ?? `Topic ${t.id.slice(2)}`, result: t.criteria ?? 'unclear', confirmed: t.confirmed ?? false,
    })),
  };
}
function run(s: Scenario): Normalised {
  return normalise(applyScorecardFn()(levelsOf(s), ledgerOf(s), s.scorecard, reviewGateOf(s)));
}

// ---- scenario helpers ------------------------------------------------------------------------
const c = (i: number) => tid(`c${i}`);
const CHECK = tid('q1');
const CRIT = tid('k1');
const CRIT2 = tid('k2');

function card(items: { id: string; weight?: number; rated?: boolean }[], over: Partial<ScorecardJson> = {}): ScorecardJson {
  const ratedCount = items.filter((x) => x.rated !== false).length || 1;
  const equal = Math.floor(10000 / ratedCount);
  const list: ScorecardItemJson[] = items.map((x) => ({ topic_id: x.id, rated: x.rated !== false, weight_bps: x.weight ?? (x.rated === false ? 0 : equal) }));
  return {
    schema: 1, weights_mode: items.some((x) => x.weight !== undefined) ? 'custom' : 'equal', items: list, criteria: [],
    select_min: 65, borderline_min: 45, select_needs_coverage_pct: 60, strong_no_caps_at_borderline: true, ...over,
  };
}
/** n rated core competency topics c0..c(n-1), equal weights; statuses and levels per index. */
function ratedCore(n: number, f: (i: number) => { status: TopicStatus; level?: Level | null }): { topics: T[]; scorecard: ScorecardJson } {
  const topics = Array.from({ length: n }, (_, i) => ({ id: c(i), block: 'core' as const, ...f(i) }));
  return { topics, scorecard: card(topics.map((t) => ({ id: t.id }))) };
}
const covered = (level: Level | null) => ({ status: 'covered' as const, level });
const check = (over: Partial<T>): T => ({ id: CHECK, block: 'qualify', status: 'covered', title: 'Right to work', criteria: 'met', confirmed: false, ...over });
const failedGate: Gate = { status: 'failed', failed_topic_id: CHECK, confirmed: true, heard: 'no I need a visa' };
const withCriteria = (sc: ScorecardJson, entries: ScorecardCriteriaJson[]): ScorecardJson => ({ ...sc, criteria: entries });

// ---------------------------------------------------------------------------------------------
describe('step 0: the cut-short floor (owner A2, decision 27)', () => {
  it('1 of 10 rated topics answered after a dropped connection gives no verdict (too_little_interview)', () => {
    const s = ratedCore(10, (i) => (i === 0 ? covered(5) : { status: 'not_reached' }));
    const r = run({ ...s, end_reason: 'candidate_left' });
    expect(r.outcome).toBe('none');
    expect(r.cutShort).toBe(true);
    expect(r.overall).toBeNull();
  });
  it('5 of 10 rated topics answered gives a verdict (here Borderline: coverage 50% < 60%)', () => {
    const s = ratedCore(10, (i) => (i < 5 ? covered(4) : { status: 'not_reached' }));
    const r = run({ ...s, end_reason: 'candidate_left' });
    expect(r.outcome).toBe('borderline');
    expect(r.overall).toBe(75);
  });
  it('a stop the candidate asked for with 2 of 6 answered gives no verdict', () => {
    const s = ratedCore(6, (i) => (i < 2 ? covered(5) : { status: 'ended_early' }));
    const r = run({ ...s, end_reason: 'candidate_end' });
    expect(r.outcome).toBe('none');
    expect(r.cutShort).toBe(true);
  });
  it('the floor applies whatever the ending: silence with 1 of 4 answered gives no verdict', () => {
    const s = ratedCore(4, (i) => (i === 0 ? covered(5) : { status: 'unanswered' }));
    expect(run({ ...s, end_reason: 'silence' }).outcome).toBe('none');
  });
  it('the floor applies even to a session that ran to the end', () => {
    const s = ratedCore(4, (i) => (i === 0 ? covered(5) : { status: 'unanswered' }));
    expect(run({ ...s, end_reason: 'completed' }).outcome).toBe('none');
  });
  it('ceil(eligible / 2): 2 of 5 answered gives no verdict', () => {
    const s = ratedCore(5, (i) => (i < 2 ? covered(4) : { status: 'not_reached' }));
    expect(run({ ...s, end_reason: 'candidate_left' }).outcome).toBe('none');
  });
  it('ceil(eligible / 2): 3 of 5 answered gives a verdict (Select: coverage exactly 60%)', () => {
    const s = ratedCore(5, (i) => (i < 3 ? covered(4) : { status: 'not_reached' }));
    expect(run({ ...s, end_reason: 'candidate_left' }).outcome).toBe('select');
  });
  it('a declined topic counts as answered', () => {
    const s = ratedCore(4, (i) => (i < 2 ? { status: 'declined', level: 2 } : { status: 'not_reached' }));
    expect(run({ ...s, end_reason: 'candidate_left' }).outcome).toBe('reject'); // m 2 -> 25
  });
  it('a partial topic counts as answered', () => {
    const s = ratedCore(4, (i) => (i < 2 ? { status: 'partial', level: 3 } : { status: 'not_reached' }));
    expect(run({ ...s, end_reason: 'candidate_left' }).outcome).toBe('borderline'); // m 3 -> 50
  });
  it('unanswered, not reached and ended early do not count as answered', () => {
    const statuses: TopicStatus[] = ['unanswered', 'not_reached', 'ended_early'];
    for (const status of statuses) {
      const s = ratedCore(4, (i) => (i === 0 ? covered(5) : { status }));
      expect(run({ ...s, end_reason: 'candidate_left' }).outcome).toBe('none');
    }
  });
  it('topics skipped for time leave `eligible`: 2 answered of 4 eligible (6 more skipped for time) gives a verdict', () => {
    const s = ratedCore(10, (i) => (i < 2 ? covered(4) : i < 4 ? { status: 'not_reached' } : { status: 'skipped_time' }));
    const r = run(s);
    expect(r.outcome).not.toBe('none');
    expect(r.outcome).toBe('borderline'); // coverage 2 of 10 rated = 20% < 60%
  });
  it('a bot whose rated topics were all skipped for time has eligible 0 and goes on (step 6: Borderline)', () => {
    const s = ratedCore(4, () => ({ status: 'skipped_time' }));
    const r = run(s);
    expect(r.outcome).toBe('borderline');
    expect(r.overall).toBeNull();
  });
  it('unrated topics are not part of the floor', () => {
    const topics: T[] = [
      { id: c(0), block: 'core', ...covered(4) }, { id: c(1), block: 'core', ...covered(4) },
      ...Array.from({ length: 8 }, (_, i): T => ({ id: c(i + 2), block: 'core', status: 'not_reached' })),
    ];
    const scorecard = card([{ id: c(0) }, { id: c(1) }, ...Array.from({ length: 8 }, (_, i) => ({ id: c(i + 2), rated: false }))]);
    const r = run({ topics, scorecard, end_reason: 'candidate_left' });
    expect(r.outcome).toBe('select');
    expect(r.overall).toBe(75);
  });
  it('a confirmed must-have fail gives Reject even below the floor (step 1 is exempt)', () => {
    const s = ratedCore(10, (i) => (i === 0 ? covered(5) : { status: 'not_reached' }));
    const r = run({ ...s, topics: [check({ criteria: 'not_met', confirmed: true }), ...s.topics], end_reason: 'candidate_left' });
    expect(r.outcome).toBe('reject');
  });
  it('an unconfirmed live gate fail gives Borderline even with nothing answered (step 2 is exempt)', () => {
    const s = ratedCore(4, () => ({ status: 'skipped_gate' }));
    const r = run({ ...s, topics: [check({ criteria: 'unclear', confirmed: false }), ...s.topics], gate: failedGate, end_reason: 'completed' });
    expect(r.outcome).toBe('borderline');
  });
});

describe('step 1: a must-have confirmed not met gives Reject', () => {
  it('Reject with the reason "Did not meet: {title}", even when every rated topic is Strong yes', () => {
    const s = ratedCore(2, () => covered(5));
    const r = run({ ...s, topics: [check({ criteria: 'not_met', confirmed: true }), ...s.topics] });
    expect(r.outcome).toBe('reject');
    expect(r.reasons.some((x) => /did not meet/i.test(x) && x.includes('Right to work'))).toBe(true);
    expect(r.codes).toContain('must_have_not_met');
  });
  it('a live gate fail that the review confirms gives Reject (step 1 before step 2)', () => {
    const s = ratedCore(2, () => ({ status: 'skipped_gate' }));
    const r = run({ ...s, topics: [check({ criteria: 'not_met', confirmed: true }), ...s.topics], gate: failedGate });
    expect(r.outcome).toBe('reject');
  });
  it('a must-have that is met has no effect', () => {
    const s = ratedCore(2, () => covered(5));
    expect(run({ ...s, topics: [check({ criteria: 'met' }), ...s.topics] }).outcome).toBe('select');
  });
});

describe('step 2: a live gate fail the review could not confirm gives Borderline', () => {
  it('review unclear: Borderline with the "could not confirm" reason', () => {
    const s = ratedCore(2, () => ({ status: 'skipped_gate' }));
    const r = run({ ...s, topics: [check({ criteria: 'unclear' }), ...s.topics], gate: failedGate });
    expect(r.outcome).toBe('borderline');
    expect(r.reasons.some((x) => /could not confirm/i.test(x))).toBe(true);
    expect(r.codes).toContain('gate_unconfirmed');
  });
  it('review not_met but not confirmed (M5): Borderline, never Reject', () => {
    const s = ratedCore(2, () => ({ status: 'skipped_gate' }));
    const r = run({ ...s, topics: [check({ criteria: 'not_met', confirmed: false }), ...s.topics], gate: failedGate });
    expect(r.outcome).toBe('borderline');
  });
  it('review says met: still Borderline (the live fail was not confirmed)', () => {
    const s = ratedCore(2, () => ({ status: 'skipped_gate' }));
    const r = run({ ...s, topics: [check({ criteria: 'met' }), ...s.topics], gate: failedGate });
    expect(r.outcome).toBe('borderline');
  });
});

describe('steps 3 and 4: weighted mean, overall 0..100, thresholds', () => {
  it('equal weights: levels 5 and 3 give m 4, overall 75, Select', () => {
    const s = ratedCore(2, (i) => covered(i === 0 ? 5 : 3));
    const r = run(s);
    expect(r.overall).toBe(75);
    expect(r.outcome).toBe('select');
  });
  it('typed (custom) weights 80/20: levels 5 and 2 give m 4.4, overall 85, Select', () => {
    const topics: T[] = [{ id: c(0), block: 'core', ...covered(5) }, { id: c(1), block: 'core', ...covered(2) }];
    const r = run({ topics, scorecard: card([{ id: c(0), weight: 8000 }, { id: c(1), weight: 2000 }]) });
    expect(r.overall).toBe(85);
    expect(r.outcome).toBe('select');
  });
  it('the same levels with equal weights give m 3.5, overall 63, Borderline', () => {
    const topics: T[] = [{ id: c(0), block: 'core', ...covered(5) }, { id: c(1), block: 'core', ...covered(2) }];
    const r = run({ topics, scorecard: card([{ id: c(0) }, { id: c(1) }]) });
    expect(r.overall).toBe(63);
    expect(r.outcome).toBe('borderline');
  });
  it('renormalises over the scored items when a level is missing (custom 50/25/25, levels -, 5, 3: m 4, overall 75)', () => {
    const topics: T[] = [
      { id: c(0), block: 'core', ...covered(null) }, { id: c(1), block: 'core', ...covered(5) }, { id: c(2), block: 'core', ...covered(3) },
    ];
    const r = run({ topics, scorecard: card([{ id: c(0), weight: 5000 }, { id: c(1), weight: 2500 }, { id: c(2), weight: 2500 }]) });
    expect(r.overall).toBe(75);
    expect(r.outcome).toBe('select'); // coverage 2 of 3 = 67% >= 60%
  });
  it('renormalises with equal weights too; the missing levels lower only the coverage (4 rated, 2 scored at 4: overall 75, Borderline)', () => {
    const s = ratedCore(4, (i) => covered(i < 2 ? 4 : null));
    const r = run(s);
    expect(r.overall).toBe(75);
    expect(r.outcome).toBe('borderline');
  });
  it('overall exactly at Select is Select; one point under is Borderline', () => {
    const s = ratedCore(2, () => covered(4)); // 75
    expect(run({ ...s, scorecard: { ...s.scorecard, select_min: 75, borderline_min: 45 } }).outcome).toBe('select');
    expect(run({ ...s, scorecard: { ...s.scorecard, select_min: 76, borderline_min: 45 } }).outcome).toBe('borderline');
  });
  it('overall exactly at Borderline is Borderline; under it is Reject', () => {
    const s = ratedCore(2, () => covered(3)); // 50
    expect(run({ ...s, scorecard: { ...s.scorecard, select_min: 65, borderline_min: 50 } }).outcome).toBe('borderline');
    expect(run({ ...s, scorecard: { ...s.scorecard, select_min: 65, borderline_min: 51 } }).outcome).toBe('reject');
  });
  it('a low mean is Reject (levels 2 and 2: overall 25)', () => {
    const r = run(ratedCore(2, () => covered(2)));
    expect(r.overall).toBe(25);
    expect(r.outcome).toBe('reject');
  });
  it('overall 100 and 0 at the ends of the scale', () => {
    expect(run(ratedCore(3, () => covered(5))).overall).toBe(100);
    const low = ratedCore(3, () => covered(1));
    expect(run({ ...low, scorecard: { ...low.scorecard, strong_no_caps_at_borderline: false } }).overall).toBe(0);
  });
});

describe('step 5: caps', () => {
  const strongCore = () => ratedCore(2, () => covered(5)); // overall 100, Select before caps
  const critTopic = (over: Partial<T>): T => ({ id: CRIT, block: 'core', status: 'covered', title: 'Can join in time', ...over });

  it('a confirmed not-met criteria topic set to "Reject" gives Reject', () => {
    const s = strongCore();
    const r = run({ topics: [...s.topics, critTopic({ criteria: 'not_met', confirmed: true })],
      scorecard: withCriteria(s.scorecard, [{ topic_id: CRIT, when_not_met: 'reject', rated: false }]) });
    expect(r.outcome).toBe('reject');
  });
  it('a confirmed not-met criteria topic set to "At most Borderline" caps at Borderline', () => {
    const s = strongCore();
    const r = run({ topics: [...s.topics, critTopic({ criteria: 'not_met', confirmed: true })],
      scorecard: withCriteria(s.scorecard, [{ topic_id: CRIT, when_not_met: 'at_most_borderline', rated: false }]) });
    expect(r.outcome).toBe('borderline');
  });
  it('a confirmed not-met criteria topic set to "No effect" changes nothing', () => {
    const s = strongCore();
    const r = run({ topics: [...s.topics, critTopic({ criteria: 'not_met', confirmed: true })],
      scorecard: withCriteria(s.scorecard, [{ topic_id: CRIT, when_not_met: 'no_effect', rated: false }]) });
    expect(r.outcome).toBe('select');
  });
  it('a met criteria topic set to "Reject" changes nothing', () => {
    const s = strongCore();
    const r = run({ topics: [...s.topics, critTopic({ criteria: 'met', confirmed: false })],
      scorecard: withCriteria(s.scorecard, [{ topic_id: CRIT, when_not_met: 'reject', rated: false }]) });
    expect(r.outcome).toBe('select');
  });
  it('M5: an unconfirmed not-met criteria topic is unclear, never a fail (effect "Reject" does not fire)', () => {
    const s = strongCore();
    const r = run({ topics: [...s.topics, critTopic({ criteria: 'not_met', confirmed: false })],
      scorecard: withCriteria(s.scorecard, [{ topic_id: CRIT, when_not_met: 'reject', rated: false }]) });
    expect(r.outcome).toBe('select');
  });
  it('an unclear criteria topic set to "Reject" changes nothing', () => {
    const s = strongCore();
    const r = run({ topics: [...s.topics, critTopic({ criteria: 'unclear' })],
      scorecard: withCriteria(s.scorecard, [{ topic_id: CRIT, when_not_met: 'reject', rated: false }]) });
    expect(r.outcome).toBe('select');
  });
  it('coverage below the setting caps at Borderline (2 of 5 rated scored = 40% < 60%)', () => {
    const s = ratedCore(5, (i) => (i < 2 ? covered(5) : { status: 'skipped_time' }));
    const r = run(s);
    expect(r.overall).toBe(100);
    expect(r.outcome).toBe('borderline');
  });
  it('coverage exactly at the setting does not cap (3 of 5 = 60%)', () => {
    const s = ratedCore(5, (i) => (i < 3 ? covered(5) : { status: 'skipped_time' }));
    expect(run(s).outcome).toBe('select');
  });
  it('coverage 0% required never caps', () => {
    const s = ratedCore(5, (i) => (i < 1 ? covered(5) : { status: 'skipped_time' }));
    expect(run({ ...s, scorecard: { ...s.scorecard, select_needs_coverage_pct: 0 } }).outcome).toBe('select');
  });
  it('a Strong no on a rated topic caps at Borderline when the cap is on (levels 5,5,5,1: overall 75)', () => {
    const s = ratedCore(4, (i) => covered(i < 3 ? 5 : 1));
    const r = run(s);
    expect(r.overall).toBe(75);
    expect(r.outcome).toBe('borderline');
  });
  it('the same levels give Select when the Strong-no cap is off', () => {
    const s = ratedCore(4, (i) => covered(i < 3 ? 5 : 1));
    expect(run({ ...s, scorecard: { ...s.scorecard, strong_no_caps_at_borderline: false } }).outcome).toBe('select');
  });
  it('caps never raise a result: a Reject with a Strong no and low coverage stays Reject', () => {
    const s = ratedCore(5, (i) => (i < 2 ? covered(1) : i < 3 ? covered(2) : { status: 'skipped_time' }));
    expect(run(s).outcome).toBe('reject');
  });
  it('a criteria "Reject" wins over the Borderline caps', () => {
    const s = ratedCore(4, (i) => covered(i < 3 ? 5 : 1));
    const r = run({ topics: [...s.topics, critTopic({ criteria: 'not_met', confirmed: true })],
      scorecard: withCriteria(s.scorecard, [{ topic_id: CRIT, when_not_met: 'reject', rated: false }]) });
    expect(r.outcome).toBe('reject');
  });
  it('every step that fires leaves a reason in plain words', () => {
    const s = ratedCore(4, (i) => covered(i < 3 ? 5 : 1));
    const r = run(s);
    expect(r.reasons.length).toBeGreaterThan(0);
    for (const reason of r.reasons) expect(reason.trim().length).toBeGreaterThan(0);
  });
});

describe('step 6: nothing rated was scored', () => {
  it('rated topics answered but none scored: Borderline, "Not enough rated answers", overall null', () => {
    const s = ratedCore(3, () => covered(null));
    const r = run(s);
    expect(r.outcome).toBe('borderline');
    expect(r.overall).toBeNull();
    expect(r.reasons.some((x) => /not enough rated answers/i.test(x))).toBe(true);
    expect(r.codes).toContain('not_enough_rated');
  });
});

describe('ruling Q17: skipped topics never lower the result (they lower coverage only)', () => {
  it('a topic skipped for time does not enter the mean: same overall as without it', () => {
    const withSkip = ratedCore(4, (i) => (i < 3 ? covered(4) : { status: 'skipped_time' }));
    const without = ratedCore(3, () => covered(4));
    const a = run(withSkip);
    const b = run(without);
    expect(a.overall).toBe(75);
    expect(a.overall).toBe(b.overall);
    expect(a.outcome).toBe('select'); // coverage 3 of 4 = 75%
  });
  it('a topic skipped after a failed check does not enter the mean either', () => {
    // Live gate passed in the ledger; one core topic carries skipped_gate (e.g. a later check failed
    // live and the review then confirmed it as met). It must not count as a low level.
    const s = ratedCore(4, (i) => (i < 3 ? covered(4) : { status: 'skipped_gate' }));
    expect(run(s).overall).toBe(75);
  });
});

describe('rated yes/no criteria (6.2.2) and a bot of criteria only (10.3)', () => {
  it('a rated criteria topic that is met counts as level 5 (competency 4 + criteria met: m 4.5, overall 88)', () => {
    const topics: T[] = [{ id: c(0), block: 'core', ...covered(4) }, { id: CRIT, block: 'core', status: 'covered', level: 5, criteria: 'met' }];
    const sc = withCriteria(card([{ id: c(0) }, { id: CRIT }]), [{ topic_id: CRIT, when_not_met: 'no_effect', rated: true }]);
    const r = run({ topics, scorecard: sc });
    expect(r.overall).toBe(88);
    expect(r.outcome).toBe('select');
  });
  it('a rated criteria topic confirmed not met counts as level 1 (m 2.5, overall 38, Reject)', () => {
    const topics: T[] = [{ id: c(0), block: 'core', ...covered(4) }, { id: CRIT, block: 'core', status: 'covered', level: 1, criteria: 'not_met', confirmed: true }];
    const sc = withCriteria(card([{ id: c(0) }, { id: CRIT }]), [{ topic_id: CRIT, when_not_met: 'no_effect', rated: true }]);
    const r = run({ topics, scorecard: sc });
    expect(r.overall).toBe(38);
    expect(r.outcome).toBe('reject');
  });
  it('a bot whose rated items are all criteria never gives Select, even when every one is met', () => {
    const topics: T[] = [
      { id: CRIT, block: 'core', status: 'covered', level: 5, criteria: 'met' },
      { id: CRIT2, block: 'core', status: 'covered', level: 5, criteria: 'met' },
    ];
    const sc = withCriteria(card([{ id: CRIT }, { id: CRIT2 }]), [
      { topic_id: CRIT, when_not_met: 'at_most_borderline', rated: true },
      { topic_id: CRIT2, when_not_met: 'at_most_borderline', rated: true },
    ]);
    expect(run({ topics, scorecard: sc }).outcome).toBe('borderline');
  });
  it('a bot of criteria only can still Reject', () => {
    const topics: T[] = [
      { id: CRIT, block: 'core', status: 'covered', level: 1, criteria: 'not_met', confirmed: true },
      { id: CRIT2, block: 'core', status: 'covered', level: 5, criteria: 'met' },
    ];
    const sc = withCriteria(card([{ id: CRIT }, { id: CRIT2 }]), [
      { topic_id: CRIT, when_not_met: 'reject', rated: true },
      { topic_id: CRIT2, when_not_met: 'at_most_borderline', rated: true },
    ]);
    expect(run({ topics, scorecard: sc }).outcome).toBe('reject');
  });
  it('a bot whose criteria are not rated and have effects only: Borderline when all are met (nothing rated)', () => {
    const topics: T[] = [{ id: CRIT, block: 'core', status: 'covered', criteria: 'met' }];
    const sc = withCriteria(card([]), [{ topic_id: CRIT, when_not_met: 'reject', rated: false }]);
    const r = run({ topics, scorecard: sc });
    expect(r.outcome).toBe('borderline');
    expect(r.overall).toBeNull();
  });
});

describe('each cap that fires is stored as its reason (6.5: "each step that fires is stored as a reason")', () => {
  const critTopic = (over: Partial<T>): T => ({ id: CRIT, block: 'core', status: 'covered', title: 'Can join in time', ...over });
  it('criteria Reject', () => {
    const s = ratedCore(2, () => covered(5));
    const r = run({ topics: [...s.topics, critTopic({ criteria: 'not_met', confirmed: true })],
      scorecard: withCriteria(s.scorecard, [{ topic_id: CRIT, when_not_met: 'reject', rated: false }]) });
    expect(r.codes).toContain('criteria_reject');
  });
  it('criteria At most Borderline', () => {
    const s = ratedCore(2, () => covered(5));
    const r = run({ topics: [...s.topics, critTopic({ criteria: 'not_met', confirmed: true })],
      scorecard: withCriteria(s.scorecard, [{ topic_id: CRIT, when_not_met: 'at_most_borderline', rated: false }]) });
    expect(r.codes).toContain('criteria_cap');
  });
  it('coverage', () => {
    expect(run(ratedCore(5, (i) => (i < 2 ? covered(5) : { status: 'skipped_time' }))).codes).toContain('coverage_cap');
  });
  it('strong no', () => {
    expect(run(ratedCore(4, (i) => covered(i < 3 ? 5 : 1))).codes).toContain('strong_no_cap');
  });
  it('cut short', () => {
    const s = ratedCore(10, (i) => (i === 0 ? covered(5) : { status: 'not_reached' }));
    expect(run({ ...s, end_reason: 'candidate_left' }).codes).toContain('too_little_interview');
  });
  it('no unconfirmed criteria fail leaves a criteria reason (M5)', () => {
    const s = ratedCore(2, () => covered(5));
    const r = run({ topics: [...s.topics, critTopic({ criteria: 'not_met', confirmed: false })],
      scorecard: withCriteria(s.scorecard, [{ topic_id: CRIT, when_not_met: 'reject', rated: false }]) });
    expect(r.codes).not.toContain('criteria_reject');
    expect(r.codes).not.toContain('criteria_cap');
  });
});

describe('purity', () => {
  it('does not mutate its inputs and gives the same answer twice', () => {
    const s = ratedCore(4, (i) => covered(i < 3 ? 5 : 1));
    const levels = levelsOf(s);
    const ledger = ledgerOf(s);
    const gate = reviewGateOf(s);
    const before = clone({ levels, ledger, scorecard: s.scorecard, gate });
    const a = applyScorecardFn()(levels, ledger, s.scorecard, gate);
    const b = applyScorecardFn()(levels, ledger, s.scorecard, gate);
    expect({ levels, ledger, scorecard: s.scorecard, gate }).toEqual(before);
    expect(b).toEqual(a);
  });
});

describe('property sweep: a verdict or the explicit "no result" for every input shape, never a throw', () => {
  const STATUSES: TopicStatus[] = ['covered', 'partial', 'declined', 'unanswered', 'skipped_time', 'skipped_gate', 'not_reached', 'ended_early'];
  const ENDS: EndReason[] = ['completed', 'time', 'gate_failed', 'candidate_end', 'candidate_left', 'silence', 'system'];
  const CRITERIA = ['met', 'not_met', 'unclear', null] as const;
  const EFFECTS = ['reject', 'at_most_borderline', 'no_effect'] as const;

  function generate(rand: () => number): Scenario {
    const pick = <X>(xs: readonly X[]): X => xs[Math.floor(rand() * xs.length)]!;
    const int = (lo: number, hi: number) => lo + Math.floor(rand() * (hi - lo + 1));
    const topics: T[] = [];
    const items: ScorecardItemJson[] = [];
    const criteria: ScorecardCriteriaJson[] = [];
    const custom = rand() < 0.5;
    if (rand() < 0.5) {
      topics.push({ id: CHECK, block: 'qualify', status: pick(STATUSES), title: 'Check', criteria: pick(CRITERIA), confirmed: rand() < 0.5 });
    }
    const n = int(0, 12);
    for (let i = 0; i < n; i += 1) {
      const kind = pick(['competency', 'open_ended', 'criteria'] as const);
      const id = c(i);
      const level = rand() < 0.25 ? null : (int(1, 5) as Level);
      const t: T = { id, block: 'core', status: pick(STATUSES), level };
      if (kind === 'criteria') {
        t.criteria = pick(CRITERIA);
        t.confirmed = rand() < 0.5;
        const ratedCrit = rand() < 0.5;
        criteria.push({ topic_id: id, when_not_met: pick(EFFECTS), rated: ratedCrit });
        if (ratedCrit) items.push({ topic_id: id, rated: true, weight_bps: custom ? int(0, 10000) : 1000 });
      } else if (rand() < 0.85) {
        items.push({ topic_id: id, rated: rand() < 0.8, weight_bps: custom ? int(0, 10000) : 1000 });
      }
      topics.push(t);
    }
    // Warm-up and closing topics are never rated but may appear in the ledger.
    if (rand() < 0.5) topics.unshift({ id: tid('warm1'), block: 'intro', status: pick(STATUSES) });
    if (rand() < 0.5) topics.push({ id: tid('close1'), block: 'wrapup', status: pick(STATUSES) });
    const selectMin = int(50, 95);
    const borderlineMin = int(20, Math.min(90, selectMin - 5));
    const gateRoll = rand();
    const gate: Gate | undefined = topics.some((t) => t.block === 'qualify')
      ? (gateRoll < 0.33 ? failedGate : gateRoll < 0.66 ? { status: 'passed', failed_topic_id: null, confirmed: false, heard: null } : undefined)
      : undefined;
    return {
      topics, gate, end_reason: pick(ENDS),
      scorecard: {
        schema: 1, weights_mode: custom ? 'custom' : 'equal', items, criteria,
        select_min: selectMin, borderline_min: borderlineMin,
        select_needs_coverage_pct: int(0, 100), strong_no_caps_at_borderline: rand() < 0.5,
      },
    };
  }

  it('600 generated scenarios: no throw, a known outcome, overall null or an integer 0..100', () => {
    const rand = seeded(20261222);
    for (let k = 0; k < 600; k += 1) {
      const s = generate(rand);
      let r: Normalised;
      try {
        r = run(s);
      } catch (error) {
        throw new Error(`scenario ${k} threw: ${(error as Error).message}\n${JSON.stringify(s)}`);
      }
      expect(['select', 'borderline', 'reject', 'none']).toContain(r.outcome);
      if (r.overall !== null) {
        expect(Number.isInteger(r.overall)).toBe(true);
        expect(r.overall).toBeGreaterThanOrEqual(0);
        expect(r.overall).toBeLessThanOrEqual(100);
      }
      if (r.outcome === 'none') expect(r.cutShort, `scenario ${k}: no verdict must be too_little_interview`).toBe(true);
    }
  });

  it('in every generated scenario, an answered must-have confirmed not met is Reject', () => {
    const rand = seeded(7);
    let seen = 0;
    for (let k = 0; k < 600; k += 1) {
      const s = generate(rand);
      const q = s.topics.find((t) => t.block === 'qualify');
      if (!q || q.criteria !== 'not_met' || !q.confirmed || !ANSWERED.includes(q.status)) continue;
      seen += 1;
      expect(run(s).outcome, JSON.stringify(s)).toBe('reject');
    }
    expect(seen).toBeGreaterThan(10);
  });

  it('in every generated scenario, Select never stands with a confirmed not-met criteria topic set to Reject or At most Borderline', () => {
    const rand = seeded(11);
    for (let k = 0; k < 600; k += 1) {
      const s = generate(rand);
      const r = run(s);
      if (r.outcome !== 'select') continue;
      for (const entry of s.scorecard.criteria) {
        if (entry.when_not_met === 'no_effect') continue;
        const t = s.topics.find((x) => x.id === entry.topic_id)!;
        const failed = t.criteria === 'not_met' && t.confirmed === true && ANSWERED.includes(t.status);
        expect(failed, JSON.stringify(s)).toBe(false);
      }
    }
  });

  it('in every generated scenario, a bot whose rated items are all criteria never gives Select', () => {
    const rand = seeded(13);
    for (let k = 0; k < 600; k += 1) {
      const s = generate(rand);
      const ratedIds = s.scorecard.items.filter((i) => i.rated).map((i) => i.topic_id);
      const critIds = new Set(s.scorecard.criteria.map((x) => x.topic_id));
      if (ratedIds.length === 0 || !ratedIds.every((id) => critIds.has(id))) continue;
      expect(run(s).outcome, JSON.stringify(s)).not.toBe('select');
    }
  });
});

// ---------------------------------------------------------------------------------------------
// Defaults and keeping the draft scorecard in step with the script (2.3.1, 6.2.2, 6.2.3).
// Reported interface: defaultScorecard(script), syncScorecard(script, scorecard), both returning a ScorecardV1.
// ---------------------------------------------------------------------------------------------
describe('default scorecard (6.2.3) and sync on save (2.3.1)', () => {
  type ScriptArg = ReturnType<typeof baselineScript>;
  const defaultScorecard = (s: ScriptArg): ScorecardJson =>
    (scorecardExports.defaultScorecard as (x: ScriptArg) => ScorecardJson)(s);
  const syncScorecard = (s: ScriptArg, sc: ScorecardJson): ScorecardJson =>
    (scorecardExports.syncScorecard as (x: ScriptArg, y: ScorecardJson) => ScorecardJson)(s, sc);
  const ratedIds = (sc: ScorecardJson) => sc.items.filter((i) => i.rated).map((i) => i.topic_id);
  const ratedSum = (sc: ScorecardJson) => sc.items.filter((i) => i.rated).reduce((a, i) => a + i.weight_bps, 0);

  it('defaults: equal weights, Select 65, Borderline 45, coverage 60%, strong-no cap on', () => {
    expect(defaultScorecard(baselineScript())).toMatchObject({
      schema: 1, weights_mode: 'equal', select_min: 65, borderline_min: 45, select_needs_coverage_pct: 60, strong_no_caps_at_borderline: true,
    });
  });
  it('rates every main-interview competency topic and open-ended topic with requirements, equal weights summing to 10000', () => {
    const sc = defaultScorecard(baselineScript());
    expect(ratedIds(sc).sort()).toEqual([B.comp, B.open].sort());
    expect(ratedSum(sc)).toBe(10000);
  });
  it('never rates warm-ups, must-have checks or closing topics', () => {
    const ids = defaultScorecard(baselineScript()).items.map((i) => i.topic_id);
    for (const id of [B.warm, B.check, B.close]) expect(ids).not.toContain(id);
  });
  it('a main-interview open-ended topic without requirements is not rated', () => {
    const s = baselineScript();
    s.core.sections[0]!.topics.push(openMinimal('open2', { requirements: '' }));
    expect(ratedIds(defaultScorecard(s))).not.toContain(tid('open2'));
  });
  it('a main-interview criteria topic defaults to "At most Borderline", not rated', () => {
    const s = baselineScript();
    s.core.sections[0]!.topics.push(topic('crit1', 'criteria', 'minimal'));
    const sc = defaultScorecard(s);
    expect(sc.criteria).toEqual([{ topic_id: tid('crit1'), when_not_met: 'at_most_borderline', rated: false }]);
    expect(ratedIds(sc)).not.toContain(tid('crit1'));
  });
  it('sync adds a new rateable topic as rated and recomputes equal weights', () => {
    const s = baselineScript();
    const sc = defaultScorecard(s);
    s.core.sections[0]!.topics.push(topic('comp2'));
    const synced = syncScorecard(s, sc);
    expect(ratedIds(synced).sort()).toEqual([B.comp, B.open, tid('comp2')].sort());
    expect(ratedSum(synced)).toBe(10000);
    const weights = synced.items.filter((i) => i.rated).map((i) => i.weight_bps);
    expect(Math.max(...weights) - Math.min(...weights)).toBeLessThanOrEqual(1);
  });
  it('sync drops a deleted topic', () => {
    const s = baselineScript();
    const sc = defaultScorecard(s);
    s.core.sections[0]!.topics = s.core.sections[0]!.topics.filter((t) => t.id !== B.open);
    const synced = syncScorecard(s, sc);
    expect(synced.items.map((i) => i.topic_id)).not.toContain(B.open);
    expect(ratedSum(synced)).toBe(10000);
  });
  it('sync keeps a TA choice: a topic turned off stays off', () => {
    const s = baselineScript();
    const sc = defaultScorecard(s);
    sc.items = sc.items.map((i) => (i.topic_id === B.open ? { ...i, rated: false } : i));
    expect(ratedIds(syncScorecard(s, sc))).toEqual([B.comp]);
  });
  it('sync keeps typed weights in custom mode', () => {
    const s = baselineScript();
    const sc: ScorecardJson = { ...defaultScorecard(s), weights_mode: 'custom', items: [
      { topic_id: B.comp, rated: true, weight_bps: 7000 }, { topic_id: B.open, rated: true, weight_bps: 3000 },
    ] };
    const synced = syncScorecard(s, sc);
    expect(synced.items.find((i) => i.topic_id === B.comp)?.weight_bps).toBe(7000);
    expect(synced.items.find((i) => i.topic_id === B.open)?.weight_bps).toBe(3000);
  });
});
