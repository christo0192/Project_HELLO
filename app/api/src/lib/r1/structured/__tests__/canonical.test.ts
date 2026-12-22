/**
 * Slice S2 contract tests for `lib/r1/structured/canonical.ts` (design v3 sections 2.2, 2.5, 9.1 S2).
 * content_sha = SHA-256 of the canonical JSON (sorted keys, no spaces, UTF-8) of {script, scorecard, spoken};
 * scorecard_sha = the same of {scorecard} alone. Both are 64 lower-case hex characters (the DB checks the format).
 */
import { createHash } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import * as canonicalModule from '../canonical.js';
import {
  B, baselineScorecard, baselineScript, baselineSpoken, clone, levelsJson, section, topic,
  type ScorecardJson, type ScriptJson, type SpokenJson,
} from './builders.js';

// ---------------------------------------------------------------------------------------------
// BUILDER INTERFACE (names and shapes as reported by the builder; align here in one edit).
// Named by the design: canonicalScriptSha (9.1 S2).
// Reported interface:
//   - canonicalJson(value) => the canonical JSON text; canonicalScriptSha(value) => sha256 hex of it.
//   - contentSha({script, scorecard, spoken}) => the version's content_sha.
//   - scorecardSha(scorecard) => the version's scorecard_sha, i.e. the sha of {scorecard}.
//   - questionSourceSha({title, kind, requirements, section_goal, role_name, job_description}),
//     levelsSourceSha({requirements, section_goal}) => the from_sha values of section 4.
// ---------------------------------------------------------------------------------------------
const canonicalExports = canonicalModule as unknown as Record<string, unknown>;
function exported<T>(name: string): T {
  const value = canonicalExports[name];
  if (value === undefined) throw new Error(`export "${name}" is missing: align the interface block`);
  return value as T;
}
const contentSha = (script: unknown, scorecard: unknown, spoken: unknown): string =>
  exported<(v: { script: unknown; scorecard: unknown; spoken: unknown }) => string>('contentSha')({ script, scorecard, spoken });
const scorecardSha = (scorecard: unknown): string => exported<(v: unknown) => string>('scorecardSha')(scorecard);
const canonicalJson = (value: unknown): string => exported<(v: unknown) => string>('canonicalJson')(value);
const canonicalScriptSha = (value: unknown): string => exported<(v: unknown) => string>('canonicalScriptSha')(value);
interface QuestionSource { title: string; kind: string; requirements: string; section_goal: string; role_name: string; job_description: string }
const questionSourceSha = (v: QuestionSource): string => exported<(x: QuestionSource) => string>('questionSourceSha')(v);
const levelsSourceSha = (v: { requirements: string; section_goal: string }): string =>
  exported<(x: { requirements: string; section_goal: string }) => string>('levelsSourceSha')(v);
// ---------------------------------------------------------------------------------------------

/** Independent reading of "canonical JSON: sorted keys, no spaces". */
function referenceCanonical(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(referenceCanonical).join(',')}]`;
  if (value !== null && typeof value === 'object') {
    const obj = value as Record<string, unknown>;
    return `{${Object.keys(obj).sort().map((k) => `${JSON.stringify(k)}:${referenceCanonical(obj[k])}`).join(',')}}`;
  }
  return JSON.stringify(value);
}
const sha256 = (text: string): string => createHash('sha256').update(Buffer.from(text, 'utf8')).digest('hex');

/** Rebuild every object with its keys in reverse order (same content, different key order). */
function reverseKeys<T>(value: T): T {
  if (Array.isArray(value)) return value.map(reverseKeys) as T;
  if (value !== null && typeof value === 'object') {
    const obj = value as Record<string, unknown>;
    const out: Record<string, unknown> = {};
    for (const k of Object.keys(obj).reverse()) out[k] = reverseKeys(obj[k]);
    return out as T;
  }
  return value;
}

const HEX64 = /^[a-f0-9]{64}$/;
const base = () => ({ script: baselineScript(), scorecard: baselineScorecard(), spoken: baselineSpoken() });
const shaOf = (x: { script: ScriptJson; scorecard: ScorecardJson; spoken: SpokenJson }) => contentSha(x.script, x.scorecard, x.spoken);

describe('canonical JSON (2.2)', () => {
  it('sorts keys at every depth and writes no whitespace between tokens', () => {
    expect(canonicalJson({ b: 1, a: { d: [3, { z: 1, y: 2 }], c: 'x y' } })).toBe('{"a":{"c":"x y","d":[3,{"y":2,"z":1}]},"b":1}');
  });
  it('keeps array order', () => {
    expect(canonicalJson([3, 1, 2])).toBe('[3,1,2]');
  });
  it('equals the reference reading for a full version body', () => {
    const v = base();
    expect(canonicalJson(v)).toBe(referenceCanonical(v));
  });
  it('is the same text for the same content written with any key order or indentation', () => {
    const v = base();
    const pretty = JSON.parse(JSON.stringify(reverseKeys(v), null, 2)) as unknown;
    expect(canonicalJson(pretty)).toBe(canonicalJson(v));
  });
  it('keeps the spaces inside string values (only the separators carry no spaces)', () => {
    expect(canonicalJson({ a: '  two  spaces ' })).toBe('{"a":"  two  spaces "}');
  });
});

describe('content_sha (canonicalScriptSha)', () => {
  it('is 64 lower-case hex characters', () => {
    expect(shaOf(base())).toMatch(HEX64);
  });
  it('is SHA-256 of the UTF-8 canonical JSON of {script, scorecard, spoken}', () => {
    const v = base();
    expect(shaOf(v)).toBe(sha256(referenceCanonical({ script: v.script, scorecard: v.scorecard, spoken: v.spoken })));
  });
  it('hashes non-ASCII text as UTF-8', () => {
    const v = base();
    v.spoken.candidate_facts = 'Salary range: ₹18–24 lakh. Café on site.';
    expect(shaOf(v)).toBe(sha256(referenceCanonical({ script: v.script, scorecard: v.scorecard, spoken: v.spoken })));
  });
  it('is stable under key order at every depth', () => {
    const v = base();
    expect(contentSha(reverseKeys(v.script), reverseKeys(v.scorecard), reverseKeys(v.spoken))).toBe(shaOf(v));
  });
  it('is stable across a JSON round trip with indentation', () => {
    const v = base();
    const round = JSON.parse(JSON.stringify(v, null, 4)) as typeof v;
    expect(shaOf(round)).toBe(shaOf(v));
  });
  it('is deterministic', () => {
    expect(shaOf(base())).toBe(shaOf(base()));
  });

  const changes: [string, (v: { script: ScriptJson; scorecard: ScorecardJson; spoken: SpokenJson }) => void][] = [
    ['a question text', (v) => { v.script.core.sections[0]!.topics[0]!.question.text += ' And why?'; }],
    ['a topic title', (v) => { v.script.core.sections[0]!.topics[0]!.title = 'Search systems'; }],
    ['requirements', (v) => { v.script.core.sections[0]!.topics[0]!.requirements += ' Also caching.'; }],
    ['a pass rule', (v) => { v.script.qualifications.topics[0]!.pass_rule = 'Says yes clearly.'; }],
    ['a depth', (v) => { v.script.core.sections[0]!.topics[0]!.depth = 'deep_dive'; }],
    ['a topic kind', (v) => { v.script.core.sections[0]!.topics[1]!.kind = 'competency'; }],
    ['the topic order', (v) => { v.script.core.sections[0]!.topics.reverse(); }],
    ['the section order', (v) => {
      v.script.core.sections.push(section('core2', [topic('comp2')]));
      v.script.core.sections.reverse();
    }],
    ['a section goal', (v) => { v.script.core.sections[0]!.goal = 'Something else.'; }],
    ['small talk', (v) => { v.script.intro.small_talk = false; }],
    ['the intro text', (v) => { v.script.intro.intro_text += ' Welcome.'; }],
    ['answering candidate questions', (v) => { v.script.wrapup.answer_candidate_questions = false; }],
    ['the closing note', (v) => { v.script.wrapup.closing_note = 'Goodbye.'; }],
    ['personalisation', (v) => { v.script.core.sections[0]!.topics[0]!.personalise = true; }],
    ['level texts', (v) => { v.script.core.sections[0]!.topics[0]!.levels = levelsJson(); }],
    ['a weight', (v) => { v.scorecard.weights_mode = 'custom'; v.scorecard.items[0]!.weight_bps = 7000; v.scorecard.items[1]!.weight_bps = 3000; }],
    ['a rated flag', (v) => { v.scorecard.items[1]!.rated = false; }],
    ['the Select threshold', (v) => { v.scorecard.select_min = 70; }],
    ['the coverage setting', (v) => { v.scorecard.select_needs_coverage_pct = 80; }],
    ['the strong-no cap', (v) => { v.scorecard.strong_no_caps_at_borderline = false; }],
    ['a criteria effect', (v) => { v.scorecard.criteria = [{ topic_id: B.comp, when_not_met: 'reject', rated: false }]; }],
    ['max_minutes', (v) => { v.spoken.max_minutes = 20; }],
    ['the role name', (v) => { v.spoken.role_name = 'ML Engineer'; }],
    ['the job description', (v) => { v.spoken.job_description += ' You will mentor others.'; }],
    ['the facts', (v) => { v.spoken.candidate_facts = 'The role is remote.'; }],
  ];
  it.each(changes)('changes when %s changes', (_what, mutate) => {
    const before = base();
    const after = clone(before);
    mutate(after);
    expect(shaOf(after)).not.toBe(shaOf(before));
  });
});

describe('scorecard_sha (canonicalScorecardSha)', () => {
  it('is SHA-256 of the UTF-8 canonical JSON of {scorecard}', () => {
    const sc = baselineScorecard();
    const sha = scorecardSha(sc);
    expect(sha).toMatch(HEX64);
    expect(sha).toBe(sha256(referenceCanonical({ scorecard: sc })));
  });
  it('is stable under key order', () => {
    const sc = baselineScorecard();
    expect(scorecardSha(reverseKeys(sc))).toBe(scorecardSha(sc));
  });
  it('does not change when only the script or the spoken settings change', () => {
    const sc = baselineScorecard();
    const sha = scorecardSha(sc);
    const v = base();
    v.script.intro.small_talk = false;
    v.spoken.role_name = 'Other';
    expect(scorecardSha(v.scorecard)).toBe(sha);
  });
  it('changes when the scorecard changes', () => {
    const sc = baselineScorecard();
    expect(scorecardSha({ ...sc, borderline_min: 40 })).not.toBe(scorecardSha(sc));
  });
  it('differs from the content sha of the same version', () => {
    const v = base();
    expect(scorecardSha(v.scorecard)).not.toBe(shaOf(v));
  });
});

describe('canonicalScriptSha (9.1 S2: stable under key order)', () => {
  it('is SHA-256 of the UTF-8 canonical JSON of the value', () => {
    const s = baselineScript();
    expect(canonicalScriptSha(s)).toBe(sha256(referenceCanonical(s)));
  });
  it('is stable under key order and indentation', () => {
    const s = baselineScript();
    const pretty = JSON.parse(JSON.stringify(reverseKeys(s), null, 2)) as unknown;
    expect(canonicalScriptSha(pretty)).toBe(canonicalScriptSha(s));
  });
  it('differs for a script that differs in a spoken word', () => {
    const s = baselineScript();
    const t = clone(s);
    t.wrapup.closing_note = 'Thanks.';
    expect(canonicalScriptSha(t)).not.toBe(canonicalScriptSha(s));
  });
});

describe('from_sha sources (section 4)', () => {
  const q: QuestionSource = {
    title: 'Retrieval systems', kind: 'competency', requirements: 'Has built retrieval systems.',
    section_goal: 'Learn how they design systems.', role_name: 'Applied AI Engineer', job_description: 'You will build search.',
  };
  it('the question source sha is 64 hex, stable under key order', () => {
    expect(questionSourceSha(q)).toMatch(HEX64);
    expect(questionSourceSha(reverseKeys(q))).toBe(questionSourceSha(q));
  });
  it.each(Object.keys(q) as (keyof QuestionSource)[])('the question source sha changes when %s changes', (k) => {
    expect(questionSourceSha({ ...q, [k]: `${q[k]} changed` })).not.toBe(questionSourceSha(q));
  });
  it('the levels source sha changes with the requirements and the section goal only', () => {
    const l = { requirements: q.requirements, section_goal: q.section_goal };
    expect(levelsSourceSha(l)).toMatch(HEX64);
    expect(levelsSourceSha({ ...l, requirements: 'Other.' })).not.toBe(levelsSourceSha(l));
    expect(levelsSourceSha({ ...l, section_goal: 'Other.' })).not.toBe(levelsSourceSha(l));
    expect(levelsSourceSha(reverseKeys(l))).toBe(levelsSourceSha(l));
  });
});

// =============================================================================================
// Review ruling P3: canonicalJson refuses non-plain objects, ill-formed Unicode and deep nesting,
// each with CanonicalJsonError (reported interface: exported class `CanonicalJsonError`).
// =============================================================================================
describe('P3: canonicalJson refuses what it cannot hash reproducibly', () => {
  const CanonicalJsonError = (): new (...a: never[]) => Error => exported<new (...a: never[]) => Error>('CanonicalJsonError');
  const refuses = (value: unknown) => expect(() => canonicalJson(value)).toThrow(CanonicalJsonError());
  class Thing { constructor(public readonly a = 1) {} }
  const nest = (depth: number): unknown => { let v: unknown = 1; for (let i = 0; i < depth; i += 1) v = [v]; return v; };

  it('refuses a Date', () => refuses({ at: new Date(0) }));
  it('refuses a Map', () => refuses({ m: new Map([['a', 1]]) }));
  it('refuses a Set', () => refuses([new Set([1])]));
  it('refuses a class instance', () => refuses({ t: new Thing() }));
  it('refuses a lone high surrogate in a string', () => refuses({ text: 'abc\uD800' }));
  it('refuses a lone low surrogate in a key', () => refuses({ ['k\uDC00']: 1 }));
  it('refuses nesting far deeper than 64', () => refuses(nest(200)));
  it('accepts ordinary nesting and a well-formed surrogate pair', () => {
    expect(() => canonicalJson(nest(10))).not.toThrow();
    expect(canonicalJson({ e: '😀' })).toBe(referenceCanonical({ e: '😀' }));
  });
});
