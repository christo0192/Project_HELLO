/**
 * Slice S2 contract tests for `lib/r1/structured/estimate.ts` (design v3 section 2.4, 9.1 S2).
 * The cases live in `../__fixtures__/estimate-cases.json`, shared with the Python mirror
 * (`r1_structured_estimate.py`, S5) and the web builder (`lexy-bots-estimate.ts`, S8). Every
 * expected number in it was computed by hand from the table in 2.4:
 *   competency 90 / 240 / 420, criteria 30 / 60 / 90, open-ended 90 / 180 / 300 (Light / Probing / Deep);
 *   fixed: hello and introduction 60, small talk 60 when on, each section bridge 10, closing line 30.
 */
import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import * as estimateModule from '../estimate.js';
import { baselineScript, clone, section, topic, type Depth, type ScriptJson, type TopicKind } from './builders.js';

// ---------------------------------------------------------------------------------------------
// BUILDER INTERFACE (names and shapes as reported by the builder; align here in one edit).
// Named by the design: estimateScript.
// Reported interface:
//   - estimateScript(script) => {total_seconds, fixed_seconds, topics: [{topic_id, block, section_id, seconds}]}
//   - topicEstimateSeconds(kind, depth) => seconds for one topic
//   - estimateOverLimit(totalSeconds, maxMinutes) => boolean
// ---------------------------------------------------------------------------------------------
interface EstimateResult {
  total_seconds: number; fixed_seconds: number;
  topics: { topic_id: string; block: string; section_id: string | null; seconds: number }[];
}
const estimateExports = estimateModule as unknown as Record<string, unknown>;
function exported<T>(name: string): T {
  const value = estimateExports[name];
  if (value === undefined) throw new Error(`export "${name}" is missing: align the interface block`);
  return value as T;
}
const estimate = (script: unknown): EstimateResult => exported<(s: unknown) => EstimateResult>('estimateScript')(script);
const totalSeconds = (script: unknown): number => estimate(script).total_seconds;
const topicSeconds = (kind: TopicKind, depth: Depth): number =>
  exported<(k: TopicKind, d: Depth) => number>('topicEstimateSeconds')(kind, depth);
const overLimit = (total: number, maxMinutes: number): boolean =>
  exported<(t: number, m: number) => boolean>('estimateOverLimit')(total, maxMinutes);
// ---------------------------------------------------------------------------------------------

interface EstimateCase { name: string; script: ScriptJson; expected: { total_seconds: number; topic_seconds: Record<string, number> } }
const FIXTURE_URL = new URL('../__fixtures__/estimate-cases.json', import.meta.url);
const fixture = JSON.parse(readFileSync(FIXTURE_URL, 'utf8')) as { cases: EstimateCase[] };
const byName = (name: string): EstimateCase => {
  const c = fixture.cases.find((x) => x.name === name);
  if (!c) throw new Error(`fixture case ${name} missing`);
  return c;
};

describe('the shared fixture is plain inputs and expected outputs', () => {
  it('has only {cases: [{name, script, expected: {total_seconds, topic_seconds}}]}', () => {
    expect(Object.keys(fixture)).toEqual(['cases']);
    expect(fixture.cases.length).toBeGreaterThanOrEqual(15);
    for (const c of fixture.cases) {
      expect(Object.keys(c).sort()).toEqual(['expected', 'name', 'script']);
      expect(Object.keys(c.expected).sort()).toEqual(['topic_seconds', 'total_seconds']);
      expect(Number.isInteger(c.expected.total_seconds)).toBe(true);
    }
    expect(new Set(fixture.cases.map((c) => c.name)).size).toBe(fixture.cases.length);
  });
  it('covers every kind and depth, small talk on and off, the starter, 10 and 30 minutes exactly and the largest script', () => {
    for (const kind of ['competency', 'criteria', 'open_ended']) {
      for (const depth of ['minimal', 'probing', 'deep_dive']) byName(`one_${kind}_${depth}_small_talk_off`);
    }
    expect(fixture.cases.some((c) => c.script.intro.small_talk)).toBe(true);
    expect(fixture.cases.some((c) => !c.script.intro.small_talk)).toBe(true);
    expect(byName('exactly_ten_minutes').expected.total_seconds).toBe(600);
    expect(byName('exactly_thirty_minutes').expected.total_seconds).toBe(1800);
    const largest = byName('largest_allowed_script').script;
    const count = largest.intro.topics.length + largest.qualifications.topics.length
      + largest.core.sections.reduce((n, s) => n + s.topics.length, 0) + largest.wrapup.topics.length;
    expect(count).toBe(30);
    expect(largest.core.sections).toHaveLength(8);
    byName('starter_script');
  });
});

describe('estimateScript matches every fixture case (2.4)', () => {
  it.each(fixture.cases.map((c) => [c.name, c] as const))('%s', (_name, c) => {
    expect(totalSeconds(clone(c.script))).toBe(c.expected.total_seconds);
  });
});

describe('per-topic seconds (2.4 table)', () => {
  const table: [TopicKind, Depth, number][] = [
    ['competency', 'minimal', 90], ['competency', 'probing', 240], ['competency', 'deep_dive', 420],
    ['criteria', 'minimal', 30], ['criteria', 'probing', 60], ['criteria', 'deep_dive', 90],
    ['open_ended', 'minimal', 90], ['open_ended', 'probing', 180], ['open_ended', 'deep_dive', 300],
  ];
  it.each(table)('%s at %s is %i s', (kind, depth, seconds) => {
    expect(topicSeconds(kind, depth)).toBe(seconds);
  });
  it.each(fixture.cases.map((c) => [c.name, c] as const))('every topic of %s has the fixture seconds', (_name, c) => {
    const topics = [
      ...c.script.intro.topics, ...c.script.qualifications.topics,
      ...c.script.core.sections.flatMap((s) => s.topics), ...c.script.wrapup.topics,
    ];
    for (const t of topics) expect(topicSeconds(t.kind, t.depth)).toBe(c.expected.topic_seconds[t.id]);
  });
});

describe('the per-topic breakdown of estimateScript', () => {
  it.each(fixture.cases.map((c) => [c.name, c] as const))('%s: one entry per topic with the fixture seconds, fixed part = total - topics', (_name, c) => {
    const r = estimate(clone(c.script));
    const got = Object.fromEntries(r.topics.map((t) => [t.topic_id, t.seconds]));
    expect(got).toEqual(c.expected.topic_seconds);
    const topicSum = Object.values(c.expected.topic_seconds).reduce((a, b) => a + b, 0);
    expect(r.fixed_seconds).toBe(c.expected.total_seconds - topicSum);
  });
  it('names the block and the section of each topic', () => {
    const s = baselineScript();
    const r = estimate(s);
    const byId = new Map(r.topics.map((t) => [t.topic_id, t]));
    expect(byId.get(s.intro.topics[0]!.id)?.block).toBe('intro');
    expect(byId.get(s.qualifications.topics[0]!.id)?.block).toBe('qualify');
    expect(byId.get(s.core.sections[0]!.topics[0]!.id)).toMatchObject({ block: 'core', section_id: s.core.sections[0]!.id });
    expect(byId.get(s.wrapup.topics[0]!.id)?.block).toBe('wrapup');
  });
});

describe('over the limit', () => {
  it('exactly the maximum is not over; one second more is', () => {
    expect(overLimit(1800, 30)).toBe(false);
    expect(overLimit(1801, 30)).toBe(true);
    expect(overLimit(600, 10)).toBe(false);
    expect(overLimit(601, 10)).toBe(true);
  });
});

describe('fixed parts (2.4)', () => {
  it('small talk on adds exactly 60 s', () => {
    expect(byName('one_competency_probing_small_talk_on').expected.total_seconds
      - byName('one_competency_probing_small_talk_off').expected.total_seconds).toBe(60);
    const off = baselineScript();
    off.intro.small_talk = false;
    const on = baselineScript();
    expect(totalSeconds(on) - totalSeconds(off)).toBe(60);
  });
  it('each section bridge adds 10 s', () => {
    const one = baselineScript();
    const two = baselineScript();
    two.core.sections.push(section('core2', [topic('extra1', 'criteria', 'minimal')]));
    expect(totalSeconds(two) - totalSeconds(one)).toBe(10 + 30);
  });
  it('the baseline script is 700 s (60 + 60 + 10 + 30 + 90 + 30 + 240 + 90 + 90)', () => {
    expect(totalSeconds(baselineScript())).toBe(700);
  });
  it('the words do not change the estimate, only kinds, depths, sections and small talk', () => {
    const s = baselineScript();
    const t = clone(s);
    t.core.sections[0]!.topics[0]!.question.text = 'A much longer question about the very same thing, asked in many more words?';
    t.core.sections[0]!.topics[0]!.requirements = 'Different requirements text that is quite a lot longer than before.';
    t.intro.intro_text = 'Hello.';
    t.wrapup.closing_note = 'Goodbye and thank you very much for your time.';
    t.wrapup.answer_candidate_questions = false;
    expect(totalSeconds(t)).toBe(totalSeconds(s));
  });
  it('a depth change moves the estimate by the table difference', () => {
    const s = baselineScript();
    const t = clone(s);
    t.core.sections[0]!.topics[0]!.depth = 'deep_dive'; // competency 240 -> 420
    expect(totalSeconds(t) - totalSeconds(s)).toBe(180);
  });
  it('estimateScript does not mutate the script', () => {
    const s = baselineScript();
    const before = clone(s);
    totalSeconds(s);
    expect(s).toEqual(before);
  });
});
