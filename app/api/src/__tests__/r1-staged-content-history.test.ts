/**
 * M037 follow-up (outside review, finding 8): staged attempts written under an earlier content revision
 * keep their HR call map, red flags and second score after the content pin moves on. Owner decisions
 * (AUTHORITATIVE): a made-up offer: "enrol with a red flag for hr"; the new score sits next to the
 * current one until real advisors calibrate it: "yes"; "i donot want any bugs or any malfunctions or
 * conversational flow misses to be seen".
 *
 * The next pin bump is simulated by INJECTING a later current pair into the parser, never by editing
 * the constants, so these tests stay valid when the current pair really moves on. Also: the accepted
 * score reader versions, and the second score's total withheld when administration failed (finding 4a).
 */
import { readdirSync, readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import {
  knownStagedPins, parseR1CallMap, projectR1CallMap, R1_SCORE_READER_VERSIONS, R1_STAGED_CONTENT,
  R1_STAGED_CONTENT_HISTORY, STAGED_CONTENT_SHA256, STAGED_CONTENT_VERSION, type R1ModeRow,
  type R1StagedContentPin, type R1StagedContentRegistry,
} from '../lib/r1/call-map.js';
import { evaluateStagedAdministration } from '../lib/r1/staged-gate.js';
import {
  computeStagedScore, computeStagedScoreSafely, R1_STAGED_SCORE_ADMINISTRATION_CODES, withStagedAdministration,
} from '../lib/r1/staged-score.js';
import { rawTurns, scenario, STAGED_SESSION, stagedRows, type StagedFixture } from './support/r1-staged-call-map.js';

const FIXTURES = new URL('./fixtures/', import.meta.url);
const V64: R1StagedContentPin = {
  content_version: 'r1-content-v64+40b5c1fd3273',
  content_sha256: '40b5c1fd3273b08b0db89171b7ceeead46769bb058cfbf6861e38447ed033e64',
};
// A synthetic later revision: what the parser sees after the next pin bump.
const FUTURE: R1StagedContentPin = { content_version: 'r1-content-v999+0123456789ab', content_sha256: 'f'.repeat(64) };
const bumped = (history: readonly R1StagedContentPin[] = R1_STAGED_CONTENT_HISTORY): R1StagedContentRegistry => (
  { current: FUTURE, history });
const revisionOf = (version: string) => Number(/^r1-content-v(\d+)\+/.exec(version)![1]);

const frozen = (pair: R1StagedContentPin): StagedFixture => JSON.parse(readFileSync(
  fileURLToPath(new URL(`r1-staged-call-map.v${revisionOf(pair.content_version)}.json`, FIXTURES)), 'utf8')) as StagedFixture;
const rowsFor = (pins: unknown, map: unknown, sessionId = STAGED_SESSION): R1ModeRow[] => [
  { session_id: sessionId, event_type: 'session_facts', payload: { roleplay_mode: 'staged_v1', origin: 'api_context' } },
  { session_id: sessionId, event_type: 'session_facts', payload: { pins, roleplay_mode: 'staged_v1', call_map: map } },
];
const turnsOf = (fixture: StagedFixture, name: keyof StagedFixture['scenarios']) => fixture.scenarios[name].turns
  .map((turn) => ({ session_id: STAGED_SESSION, ...turn }));
const shown = { hideWords: false, withheld: false };

describe('staged content history: an earlier revision keeps its HR review', () => {
  it('registers revision 64 for good, append-only, with the current pair always listed', () => {
    expect(R1_STAGED_CONTENT_HISTORY).toContainEqual(V64);
    expect(Object.isFrozen(R1_STAGED_CONTENT_HISTORY)).toBe(true);
    expect(R1_STAGED_CONTENT_HISTORY.every((pair) => Object.isFrozen(pair))).toBe(true);
    // The next pin bump must append its own pair (and a frozen fixture) in the same change.
    expect(R1_STAGED_CONTENT_HISTORY).toContainEqual({ content_version: STAGED_CONTENT_VERSION, content_sha256: STAGED_CONTENT_SHA256 });
    expect(R1_STAGED_CONTENT.current).toEqual({ content_version: STAGED_CONTENT_VERSION, content_sha256: STAGED_CONTENT_SHA256 });
    const revisions = R1_STAGED_CONTENT_HISTORY.map((pair) => revisionOf(pair.content_version));
    expect(revisions).toEqual([...revisions].sort((a, b) => a - b));
    expect(new Set(revisions).size).toBe(revisions.length);
    for (const pair of R1_STAGED_CONTENT_HISTORY) {
      expect(pair.content_sha256).toMatch(/^[0-9a-f]{64}$/);
      // The worker's version names the revision and the digest's first 12 characters.
      expect(pair.content_version).toBe(`r1-content-v${revisionOf(pair.content_version)}+${pair.content_sha256.slice(0, 12)}`);
    }
  });

  it('keeps a frozen fixture for every registered pair, and nothing else claims to be one', () => {
    const files = readdirSync(fileURLToPath(FIXTURES)).filter((name) => /^r1-staged-call-map\.v\d+\.json$/.test(name)).sort();
    expect(files).toEqual(R1_STAGED_CONTENT_HISTORY.map((pair) => `r1-staged-call-map.v${revisionOf(pair.content_version)}.json`).sort());
    for (const pair of R1_STAGED_CONTENT_HISTORY) expect(frozen(pair).pins).toEqual(pair);
  });

  it('parses, gates, projects and scores every frozen map exactly as before once the current pair is a later one', () => {
    for (const pair of R1_STAGED_CONTENT_HISTORY) {
      const fixture = frozen(pair);
      for (const name of ['enrolled', 'early_end', 'noisy'] as const) {
        const s = fixture.scenarios[name];
        const rows = rowsFor(fixture.pins, s.map);
        const turns = turnsOf(fixture, name);
        const today = parseR1CallMap(rows, STAGED_SESSION);
        const later = parseR1CallMap(rows, STAGED_SESSION, bumped());
        expect(later, `${pair.content_version} ${name}`).toMatchObject({ mode: 'staged_v1', status: 'complete' });
        expect(later).toEqual(today);
        expect(later.map).toEqual(s.map);
        expect(evaluateStagedAdministration({ parsed: later, turns, sessionId: STAGED_SESSION })).toEqual(s.map_failures);
        expect(projectR1CallMap(later, turns, STAGED_SESSION, shown))
          .toEqual(projectR1CallMap(today, turns, STAGED_SESSION, shown));
        expect(computeStagedScore(later, turns, STAGED_SESSION)).toEqual(computeStagedScore(today, turns, STAGED_SESSION));
      }
    }
  });

  it('keeps the red flag for HR and its quote on a revision-64 attempt reviewed after the bump', () => {
    // The noisy call makes up offers (the owner's "enrol with a red flag for hr").
    const fixture = frozen(V64);
    const s = fixture.scenarios.noisy;
    const parsed = parseR1CallMap(rowsFor(V64, s.map), STAGED_SESSION, bumped());
    const review = projectR1CallMap(parsed, turnsOf(fixture, 'noisy'), STAGED_SESSION, shown)!;
    expect(review.status).toBe('complete');
    const flags = review.map!.events.filter((event) => event.kind === 'red_flag');
    expect(flags.length).toBeGreaterThan(0);
    expect(review.quotes.some((quote) => flags.some((flag) => flag.seq === quote.seq))).toBe(true);
    expect(computeStagedScore(parsed, turnsOf(fixture, 'noisy'), STAGED_SESSION)).toMatchObject({ status: 'complete' });
  });

  it('would lose a revision-64 attempt without its history entry (the defect the registry prevents)', () => {
    const fixture = frozen(V64);
    const parsed = parseR1CallMap(rowsFor(V64, fixture.scenarios.enrolled.map), STAGED_SESSION, bumped([]));
    expect(parsed).toEqual({ mode: 'staged_v1', status: 'invalid', map: null });
  });

  it('accepts only one pair per attempt, even when both pairs are registered', () => {
    const fixture = frozen(V64);
    const map = fixture.scenarios.enrolled.map;
    const startup = { schema: 1, mode: 'staged_v1', content_version: V64.content_version, complete: false, truncated: false, events: [] };
    const both = bumped([V64, FUTURE]);
    const rows: R1ModeRow[] = [
      ...rowsFor(V64, startup),
      { session_id: STAGED_SESSION, event_type: 'session_facts',
        payload: { pins: FUTURE, roleplay_mode: 'staged_v1', call_map: { ...map, content_version: FUTURE.content_version } } },
    ];
    expect(parseR1CallMap(rows, STAGED_SESSION, both).status).toBe('invalid');
    // The same two rows on one pair are one attempt's history.
    expect(parseR1CallMap([...rowsFor(V64, startup), rowsFor(V64, map)[1]], STAGED_SESSION, both).status).toBe('complete');
  });

  it('refuses an unregistered pair, half a registered pair, and a map that names another pair than its row', () => {
    const map = frozen(V64).scenarios.enrolled.map;
    for (const pins of [
      FUTURE,
      { ...V64, content_sha256: '0'.repeat(64) },
      { ...V64, content_version: 'r1-content-v64+000000000000' },
      { content_version: V64.content_version },
      null,
    ]) expect(parseR1CallMap(rowsFor(pins, map), STAGED_SESSION).status, JSON.stringify(pins)).toBe('invalid');
    // Row on revision 64, map claiming the later pair: invalid even when both pairs are accepted.
    expect(parseR1CallMap(rowsFor(V64, { ...map, content_version: FUTURE.content_version }), STAGED_SESSION, bumped([V64, FUTURE]))
      .status).toBe('invalid');
    expect(knownStagedPins(V64, bumped())).toEqual(V64);
    expect(knownStagedPins(FUTURE, bumped([]))).toEqual(FUTURE);
    expect(knownStagedPins({ ...V64, extra: 1 }, bumped())).toEqual(V64);
    expect(knownStagedPins(FUTURE)).toBeNull();
    expect(knownStagedPins('pins')).toBeNull();
  });

  it('still marks registered and superseded staged pins without a mode as staged, never legacy', () => {
    const lost = (pins: unknown, registry?: R1StagedContentRegistry) => parseR1CallMap(
      [{ session_id: STAGED_SESSION, event_type: 'session_facts', payload: { pins } }], STAGED_SESSION, registry);
    for (const pins of [V64, { content_sha256: '2255c65deed0b9576d53736377b2ea34ff617f862bb3982bbfe9f7b00a06d44b' },
      { content_sha256: '8c9a1025692c39fe34c6cc03c5fc69304a935b50f4112aea7419dff816cfcc58' },
      { content_version: 'r1-content-v57+abcdefabcdef' }]) {
      expect(lost(pins), JSON.stringify(pins)).toEqual({ mode: 'staged_v1', status: 'invalid', map: null });
      expect(lost(pins, bumped()).status).toBe('invalid');
    }
  });

  it('leaves legacy attempts exactly as they were', () => {
    const legacyPins = { content_sha256: 'a'.repeat(64), content_version: 'r1-content-v55+aaaaaaaaaaaa' };
    const rows: R1ModeRow[] = [
      { session_id: STAGED_SESSION, event_type: 'session_facts', payload: { pins: legacyPins, roleplay_seconds: 700 } },
      { session_id: STAGED_SESSION, event_type: 'session_facts', payload: { roleplay_mode: 'legacy' } },
    ];
    for (const registry of [undefined, bumped()]) {
      expect(parseR1CallMap(rows, STAGED_SESSION, registry)).toEqual({ mode: 'legacy', status: 'legacy', map: null });
      expect(parseR1CallMap([rows[0]], STAGED_SESSION, registry)).toEqual({ mode: 'legacy', status: 'legacy', map: null });
    }
  });
});

describe('score reader versions: append-only, one reader per map', () => {
  type Evidence = Record<string, Record<string, unknown>>;
  const withReaders = (readers: readonly string[]) => {
    const s = scenario('enrolled');
    const evidence = s.map.score_evidence as Evidence;
    Object.keys(evidence).forEach((key, i) => { evidence[key] = { ...evidence[key], reader_version: readers[i % readers.length] }; });
    return computeStagedScore(parseR1CallMap(stagedRows(s.map), STAGED_SESSION), rawTurns(s), STAGED_SESSION);
  };

  it('accepts the shipped reader and the tighter m037-s06-r2, and keeps the list append-only', () => {
    expect(R1_SCORE_READER_VERSIONS.slice(0, 2)).toEqual(['m037-s06-r1', 'm037-s06-r2']);
    expect(Object.isFrozen(R1_SCORE_READER_VERSIONS)).toBe(true);
    const baseline = withReaders(['m037-s06-r1']);
    expect(baseline).toMatchObject({ status: 'complete', reason_codes: [] });
    // Same fields and schema: the evidence a newer reader records counts the same way.
    expect(withReaders(['m037-s06-r2'])).toEqual(baseline);
  });

  it('treats an unknown reader as unsupported and a map mixing readers as unknown evidence', () => {
    const unknown = withReaders(['m037-s06-r9']);
    expect(unknown.status).toBe('insufficient_evidence');
    expect(unknown.reason_codes).toContain('reader_version_unsupported');
    const mixed = withReaders(['m037-s06-r1', 'm037-s06-r2']);
    expect(mixed).toMatchObject({ status: 'insufficient_evidence', overall: null });
    expect(mixed.reason_codes).toContain('reader_version_mixed');
    expect(mixed.components.pricing_fit.earned).toBeNull();
  });
});

describe('second score withheld when the role-play was not administered as designed (finding 4a)', () => {
  const s = scenario('enrolled');
  const parsed = parseR1CallMap(stagedRows(s.map), STAGED_SESSION);
  const complete = computeStagedScore(parsed, rawTurns(s), STAGED_SESSION);

  it('keeps the components but drops the total for every failure that removes opportunities or evidence', () => {
    expect(complete.status).toBe('complete');
    for (const code of ['stage_missing:pricing', 'stage_delivery_missing:f1', 'stage_order', 'learner_price_before_pricing',
      'unauthorized_fact_reveal', 'staged_turn_reference_invalid']) {
      const withheld = computeStagedScoreSafely(parsed, rawTurns(s), STAGED_SESSION, ['latency_unknown', code]);
      expect(withheld, code).toEqual({
        ...complete, status: 'insufficient_evidence', overall: null, reason_codes: ['administration_failed'],
      });
    }
    expect(R1_STAGED_SCORE_ADMINISTRATION_CODES).toEqual(expect.arrayContaining(['stage_missing', 'stage_delivery_missing',
      'learner_price_before_pricing', 'unauthorized_fact_reveal', 'staged_turn_reference_invalid']));
  });

  it('is unchanged by a slip, a legacy check or a scoring code, and by no codes at all', () => {
    for (const codes of [[], ['family_slip:f2'], ['counter_slip'], ['latency_p95_exceeded', 'runs_disagree', 'scoring_incomplete'],
      ['stage_missingness'], ['session_not_completed']]) {
      expect(computeStagedScoreSafely(parsed, rawTurns(s), STAGED_SESSION, codes), JSON.stringify(codes)).toEqual(complete);
    }
    expect(computeStagedScoreSafely(parsed, rawTurns(s), STAGED_SESSION)).toEqual(complete);
  });

  it('keeps an incomplete score incomplete with its own reasons, and an unavailable one unavailable', () => {
    const early = scenario('early_end');
    const partial = computeStagedScore(parseR1CallMap(stagedRows(early.map), STAGED_SESSION), rawTurns(early), STAGED_SESSION);
    const withheld = withStagedAdministration(partial, ['stage_missing:pricing']);
    expect(withheld.components).toEqual(partial.components);
    expect(withheld.reason_codes).toEqual([...new Set([...partial.reason_codes, 'administration_failed'])].sort());
    const missing = computeStagedScoreSafely(null, [], STAGED_SESSION, ['staged_map_missing', 'stage_missing:time']);
    expect(missing).toMatchObject({ status: 'unavailable', reason_codes: ['staged_map_missing'] });
  });

  it('withholds the total when the real gate finds the learner raising price before the pricing stage', () => {
    const leaked = scenario('enrolled');
    const entered = (leaked.map.events as Array<Record<string, unknown>>)
      .find((event) => event.kind === 'stage_entered' && event.stage_id === 'pricing')!;
    const early = leaked.turns.find((turn) => turn.speaker === 'bot' && turn.turn_index < (entered.turn_index as number))!;
    early.text = `${early.text} The fee is 4000 dollars.`;
    const leakedParsed = parseR1CallMap(stagedRows(leaked.map), STAGED_SESSION);
    const failures = evaluateStagedAdministration({ parsed: leakedParsed, turns: rawTurns(leaked), sessionId: STAGED_SESSION });
    expect(failures).toContain('learner_price_before_pricing');
    expect(computeStagedScoreSafely(leakedParsed, rawTurns(leaked), STAGED_SESSION, failures))
      .toMatchObject({ status: 'insufficient_evidence', overall: null, reason_codes: ['administration_failed'] });
  });
});
