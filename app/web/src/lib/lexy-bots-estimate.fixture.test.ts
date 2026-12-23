/**
 * S8: the web mirror of the structured bot time estimate (design v3 section 2.4) against the SHARED
 * fixture the API (S2) and the worker (S5) also read:
 * `app/api/src/lib/r1/structured/__fixtures__/estimate-cases.json`.
 *
 * Every case: the total in seconds, the seconds of every topic, and the minutes shown (rounded UP,
 * `ceil(seconds / 60)`, the rule `estimate.ts` states). The over-the-limit rule compares seconds
 * (`total > max_minutes * 60`) for every limit the builder accepts, 10 to 30 minutes.
 *
 * The mirror is assumed to export the same names as the API module it mirrors
 * (`app/api/src/lib/r1/structured/estimate.ts`): `estimateScript`, `topicEstimateSeconds`,
 * `estimateMinutes`, `estimateOverLimit`.
 */
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { describe, expect, it } from 'vitest';
// ── Assumed module (design 7.2: "estimate mirror `lib/lexy-bots-estimate.ts`") ──
import { estimateMinutes, estimateOverLimit, estimateScript, topicEstimateSeconds } from './lexy-bots-estimate';

interface FixtureTopic {
  id: string;
  kind: 'competency' | 'criteria' | 'open_ended';
  depth: 'minimal' | 'probing' | 'deep_dive';
}
interface FixtureScript {
  intro: { small_talk: boolean; topics: FixtureTopic[] };
  qualifications: { topics: FixtureTopic[] };
  core: { sections: Array<{ id: string; topics: FixtureTopic[] }> };
  wrapup: { topics: FixtureTopic[] };
}
interface FixtureCase {
  name: string;
  script: FixtureScript;
  expected: { total_seconds: number; topic_seconds: Record<string, number> };
}

const FIXTURE = resolve(__dirname, '../../../api/src/lib/r1/structured/__fixtures__/estimate-cases.json');
const CASES: FixtureCase[] = JSON.parse(readFileSync(FIXTURE, 'utf8')).cases;

function topicsOf(script: FixtureScript): FixtureTopic[] {
  return [
    ...script.intro.topics,
    ...script.qualifications.topics,
    ...script.core.sections.flatMap((s) => s.topics),
    ...script.wrapup.topics,
  ];
}

describe('the shared estimate fixture', () => {
  it('is read from the API package and has the cases the three mirrors share', () => {
    expect(CASES.length).toBeGreaterThanOrEqual(19);
    const names = CASES.map((c) => c.name);
    expect(new Set(names).size).toBe(names.length);
    for (const required of ['starter_script', 'exactly_ten_minutes', 'exactly_thirty_minutes']) {
      expect(names).toContain(required);
    }
  });
});

describe('the web estimate mirror gives the fixture seconds for every case', () => {
  it.each(CASES.map((c) => [c.name, c] as const))('%s: total seconds', (_name, c) => {
    expect(estimateScript(c.script as never).total_seconds).toBe(c.expected.total_seconds);
  });

  it.each(CASES.map((c) => [c.name, c] as const))('%s: seconds of every topic', (_name, c) => {
    const got: Record<string, number> = {};
    for (const t of topicsOf(c.script)) got[t.id] = topicEstimateSeconds(t.kind, t.depth);
    expect(got).toEqual(c.expected.topic_seconds);
  });

  it.each(CASES.map((c) => [c.name, c] as const))('%s: every topic is in the estimate, in script order', (_name, c) => {
    const estimate = estimateScript(c.script as never) as { topics?: Array<{ topic_id: string; seconds: number }> };
    // The API's ScriptEstimate lists every topic; a mirror that keeps the shape keeps the order.
    if (estimate.topics) {
      expect(estimate.topics.map((t) => t.topic_id)).toEqual(topicsOf(c.script).map((t) => t.id));
      expect(Object.fromEntries(estimate.topics.map((t) => [t.topic_id, t.seconds]))).toEqual(c.expected.topic_seconds);
    }
  });
});

describe('the minutes shown (rounded up)', () => {
  it.each(CASES.map((c) => [c.name, c] as const))('%s: minutes', (_name, c) => {
    const seconds = estimateScript(c.script as never).total_seconds;
    expect(estimateMinutes(seconds)).toBe(Math.ceil(c.expected.total_seconds / 60));
  });

  it('rounds a part minute up and an exact minute not at all', () => {
    expect(estimateMinutes(0)).toBe(0);
    expect(estimateMinutes(1)).toBe(1);
    expect(estimateMinutes(59)).toBe(1);
    expect(estimateMinutes(60)).toBe(1);
    expect(estimateMinutes(61)).toBe(2);
    expect(estimateMinutes(600)).toBe(10);
    expect(estimateMinutes(1620)).toBe(27);
    expect(estimateMinutes(1800)).toBe(30);
    expect(estimateMinutes(1801)).toBe(31);
  });
});

describe('the estimate against the per-bot limit (10 to 30 minutes)', () => {
  const limits = Array.from({ length: 21 }, (_, i) => 10 + i);

  it.each(CASES.map((c) => [c.name, c] as const))('%s: over the limit exactly when seconds exceed limit x 60', (_name, c) => {
    for (const max of limits) {
      expect(estimateOverLimit(c.expected.total_seconds, max), `${c.name} at ${max} min`).toBe(
        c.expected.total_seconds > max * 60,
      );
    }
  });

  it('a script of exactly 10 minutes fits a 10-minute bot; one second more does not', () => {
    const ten = CASES.find((c) => c.name === 'exactly_ten_minutes')!;
    expect(estimateScript(ten.script as never).total_seconds).toBe(600);
    expect(estimateOverLimit(600, 10)).toBe(false);
    expect(estimateOverLimit(601, 10)).toBe(true);
  });

  it('a script of exactly 30 minutes fits a 30-minute bot; one second more is over', () => {
    const thirty = CASES.find((c) => c.name === 'exactly_thirty_minutes')!;
    expect(estimateScript(thirty.script as never).total_seconds).toBe(1800);
    expect(estimateOverLimit(1800, 30)).toBe(false);
    expect(estimateOverLimit(1801, 30)).toBe(true);
  });

  it('the largest allowed script is far over every release 1 limit (a warning, computed, never a crash)', () => {
    const largest = CASES.find((c) => c.name === 'largest_allowed_script')!;
    const seconds = estimateScript(largest.script as never).total_seconds;
    expect(seconds).toBe(largest.expected.total_seconds);
    for (const max of limits) expect(estimateOverLimit(seconds, max)).toBe(true);
  });
});

describe('the seconds table (design 2.4)', () => {
  it.each([
    ['competency', 'minimal', 90],
    ['competency', 'probing', 240],
    ['competency', 'deep_dive', 420],
    ['criteria', 'minimal', 30],
    ['criteria', 'probing', 60],
    ['criteria', 'deep_dive', 90],
    ['open_ended', 'minimal', 90],
    ['open_ended', 'probing', 180],
    ['open_ended', 'deep_dive', 300],
  ] as const)('%s at %s is %i seconds', (kind, depth, seconds) => {
    expect(topicEstimateSeconds(kind, depth)).toBe(seconds);
  });
});
