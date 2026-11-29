import { describe, expect, it } from 'vitest';
import {
  clipR1Quote, parseR1CallMap, persistR1ExpectedMode, projectR1CallMap, R1_CALL_MAP_QUOTE_MAX_CHARS,
  r1SpokenOutcomeTurns, resolveR1EvidenceSpan, STAGED_CONTENT_SHA256, STAGED_CONTENT_VERSION, type R1ModeStore,
} from '../lib/r1/call-map.js';
import { rawTurns, scenario, STAGED_SESSION, stagedRows } from './support/r1-staged-call-map.js';
import { r1StagedRoleplayEnabled } from '../lib/r1/config.js';
import { maskR1Turns, R1_COMMITMENT_MASK, type R1Turn } from '../lib/r1/transcript.js';

const session = 'session-a';
const pins = { content_sha256: STAGED_CONTENT_SHA256, content_version: STAGED_CONTENT_VERSION };
const initial = () => ({ schema: 1, mode: 'staged_v1', content_version: STAGED_CONTENT_VERSION,
  complete: false, truncated: false, events: [] });
const row = (payload: unknown, session_id = session) => ({ session_id, event_type: 'session_facts', payload });
const expected = () => row({ roleplay_mode: 'staged_v1', origin: 'api_context' });
const worker = (call_map: unknown = initial()) => row({ pins, roleplay_mode: 'staged_v1', call_map });

describe('S02 authenticated historical mode and bounded call-map parsing', () => {
  it('is default off and accepts only an explicit true', () => {
    for (const value of [undefined, '', 'false', 'TRUE', '1', 'bad']) {
      expect(r1StagedRoleplayEnabled({ R1_STAGED_ROLEPLAY_ENABLED: value })).toBe(false);
    }
    expect(r1StagedRoleplayEnabled({ R1_STAGED_ROLEPLAY_ENABLED: 'true' })).toBe(true);
  });

  it('keeps old rows legacy, but either startup marker survives a lost final post', () => {
    expect(parseR1CallMap([row({ roleplay_seconds: 700 })], session).mode).toBe('legacy');
    for (const rows of [[expected()], [worker()], [expected(), worker()]]) {
      expect(parseR1CallMap(rows, session)).toMatchObject({ mode: 'staged_v1', status: 'incomplete' });
    }
  });

  it('does not downgrade an invalid final map, missing pins or conflicting mode to legacy', () => {
    for (const bad of [null, [], {}, { ...initial(), schema: 2 }, { ...initial(), complete: true },
      { ...initial(), events: [{ seq: 1, kind: 'invented' }] },
      { ...initial(), events: Array(161).fill({}) }, { ...initial(), extra: 'x'.repeat(25 * 1024) }]) {
      expect(parseR1CallMap([expected(), worker(), worker(bad)], session))
        .toMatchObject({ mode: 'staged_v1', status: 'invalid' });
    }
    for (const payload of [
      { roleplay_mode: 'staged_v1', call_map: initial() },
      { roleplay_mode: 'legacy' }, { roleplay_mode: 'future' },
      { roleplay_mode: 'staged_v1', pins: { ...pins, content_sha256: '0'.repeat(64) }, call_map: initial() },
      { roleplay_mode: 'staged_v1', pins: { ...pins, content_version: 'r1-content-v999' }, call_map: initial() },
    ]) expect(parseR1CallMap([worker(), row(payload)], session).status).toBe('invalid');
  });

  it('rejects cross-session rows and never takes an unrelated later facts row as the final map', () => {
    expect(parseR1CallMap([worker(), row({ roleplay_mode: 'staged_v1' }, 'session-b')], session).status).toBe('invalid');
    const parsed = parseR1CallMap([worker(), row({ roleplay_seconds: 999 })], session);
    expect(parsed).toMatchObject({ mode: 'staged_v1', status: 'incomplete', map: initial() });
  });

  it('detects staged pins without mode and conflicting unmarked runtime rows', () => {
    expect(parseR1CallMap([row({ pins })], session).status).toBe('invalid');
    for (const runtimePins of [pins, { ...pins, content_sha256: '0'.repeat(64) },
      { content_sha256: 'legacy', content_version: 'r1-content-v55+legacy' }]) {
      expect(parseR1CallMap([worker(), row({ pins: runtimePins })], session).status).toBe('invalid');
    }
    expect(parseR1CallMap([row({ pins: { content_version: 'r1-content-v55+legacy' } })], session).status).toBe('legacy');
  });

  it('keeps the longest consistent snapshot when startup is retried and rejects rewritten evidence', () => {
    const event = { seq: 1, kind: 'stage_entered', stage_id: 'discovery', r_sec: 0, s_sec: 280, turn_index: 12 };
    const progress = worker({ ...initial(), events: [event] });
    for (const rows of [[worker(), progress, worker()], [progress, worker()]]) {
      expect(parseR1CallMap(rows, session).map?.events).toEqual([event]);
    }
    expect(parseR1CallMap([progress, worker({ ...initial(), events: [{ ...event, turn_index: 99 }] })], session).status).toBe('invalid');
    expect(parseR1CallMap([worker({ ...initial(), truncated: true }), progress], session).map?.truncated).toBe(true);
  });

  it('requires monotonic sequence, finite clocks, closed labels and safe integer indexes', () => {
    const event = { seq: 1, kind: 'stage_entered', stage_id: 'discovery', r_sec: 0, s_sec: 280, turn_index: 12 };
    for (const events of [
      [event, event], [{ ...event, r_sec: -1 }], [{ ...event, s_sec: Infinity }],
      [{ ...event, turn_index: 1.5 }], [{ ...event, stage_id: 'other' }],
      [{ ...event, text: 'must never be stored' }],
    ]) expect(parseR1CallMap([worker({ ...initial(), events })], session).status).toBe('invalid');
    // Earlier source clocks are permitted only inside the source stage.
    expect(parseR1CallMap([worker({ ...initial(), events: [event,
      { seq: 2, kind: 'price_parked', stage_id: 'discovery', r_sec: 0, s_sec: 279,
        turn_index: 11, reply_turn_index: null, parking_spoken: false },
    ] })], session).status).toBe('invalid');
  });

  it('validates source stage membership without rejecting late observations of earlier turns', () => {
    const entry = { seq: 1, kind: 'stage_entered', stage_id: 'discovery', r_sec: 0, s_sec: 280, turn_index: 12 };
    const parked = { seq: 2, kind: 'price_parked', stage_id: 'discovery', r_sec: 10, s_sec: 290,
      turn_index: 13, reply_turn_index: null, parking_spoken: false };
    const exit = { ...entry, seq: 3, kind: 'stage_exited', r_sec: 20, s_sec: 300, turn_index: 14, exit_reason: 'clock' };
    const time = { ...entry, seq: 4, stage_id: 'time', r_sec: 21, s_sec: 301, turn_index: 15 };
    for (const events of [[parked], [entry, { ...parked, stage_id: 'pricing' }],
      [entry, exit, time, { ...parked, seq: 5, r_sec: 22, s_sec: 302, turn_index: 16 }],
      [entry, { ...exit, s_sec: 279, turn_index: 11 }]]) {
      expect(parseR1CallMap([worker({ ...initial(), events })], session).status).toBe('invalid');
    }
    expect(parseR1CallMap([worker({ ...initial(), events: [entry, exit, time, { ...parked, seq: 5 }] })], session).status).toBe('incomplete');
  });

  it('cannot claim that an unknown or timed-out answer changed behavior', () => {
    const entry = { seq: 1, kind: 'stage_entered', stage_id: 'discovery', r_sec: 0, s_sec: 280, turn_index: 12 };
    const answer = { ...entry, seq: 2, kind: 'answer_classified', family_id: 'F2', fact_id: 'time',
      fit: 'unknown', source: 'judge', status: 'timeout', behavior_applied: true };
    expect(parseR1CallMap([worker({ ...initial(), events: [entry, answer] })], session).status).toBe('invalid');
    expect(parseR1CallMap([worker({ ...initial(), events: [entry, { ...answer, behavior_applied: false }] })], session).status).toBe('incomplete');
  });

  it('rejects stages entered out of order and unclosed or repeated stages', () => {
    const event = { seq: 1, kind: 'stage_entered', stage_id: 'discovery', r_sec: 0, s_sec: 280, turn_index: 12 };
    for (const events of [
      [{ ...event, stage_id: 'pricing' }],
      [event, { ...event, seq: 2, stage_id: 'time' }],
      [event, { ...event, seq: 2, kind: 'stage_exited', exit_reason: 'clock' }, { ...event, seq: 3 }],
    ]) expect(parseR1CallMap([worker({ ...initial(), events })], session).status).toBe('invalid');
    expect(parseR1CallMap([worker({ ...initial(), events: [event,
      { ...event, seq: 2, kind: 'stage_exited', exit_reason: 'clock' },
      { ...event, seq: 3, stage_id: 'time' },
    ] })], session).status).toBe('incomplete');
  });

  it('checks code-point offsets against raw candidate text in this attempt and phase', () => {
    const turn = { session_id: session, turn_index: 4, speaker: 'candidate', phase: 'roleplay', text: '😀 café e\u0301 हिन्दी' };
    const ref = { turn_index: 4, evidence_span: [2, 6] as [number, number] };
    expect(resolveR1EvidenceSpan(ref, [turn], session)).toBe('café');
    for (const bad of [{ ...turn, session_id: 'other' }, { ...turn, speaker: 'bot' }, { ...turn, phase: 'aside' }]) {
      expect(resolveR1EvidenceSpan(ref, [bad], session)).toBeNull();
    }
    for (const span of [[-1, 2], [1, 1], [2, 99], [2.5, 4]]) {
      expect(resolveR1EvidenceSpan({ ...ref, evidence_span: span }, [turn], session)).toBeNull();
    }
    expect(resolveR1EvidenceSpan(ref, [turn, turn], session)).toBeNull();
    expect(resolveR1EvidenceSpan({ ...ref, evidence_span: [7, 9] }, [turn], session)).toBe('e\u0301');
    expect(resolveR1EvidenceSpan({ ...ref, evidence_span: [10, 16] }, [turn], session)).toBe('हिन्दी');
  });

  it('persists expected mode before returning it, reuses retries and rejects conflicts/failures', async () => {
    const rows: ReturnType<typeof row>[] = [];
    const store: R1ModeStore = { read: async () => rows, append: async (payload) => { rows.push(row(payload)); } };
    expect(await persistR1ExpectedMode(store, session)).toEqual({ roleplay_mode: 'staged_v1' });
    expect(rows).toEqual([expected()]);
    await persistR1ExpectedMode(store, session);
    expect(rows).toHaveLength(1);
    rows.push(row({ roleplay_mode: 'legacy' }));
    await expect(persistR1ExpectedMode(store, session)).rejects.toThrow('r1_mode_conflict');
    const legacyRows = [row({ pins: { content_version: 'r1-content-v55+legacy' }, roleplay_seconds: 700 })];
    await expect(persistR1ExpectedMode({ read: async () => legacyRows,
      append: async payload => { legacyRows.push(row(payload)); } }, session)).rejects.toThrow('r1_mode_conflict');
    expect(legacyRows).toHaveLength(1);
    await expect(persistR1ExpectedMode({ read: async () => [], append: async () => { throw Error('offline'); } }, session)).rejects.toThrow();
  });
});

describe('S02 mode-aware scorer mask seam', () => {
  const turns: R1Turn[] = [
    { index: 1, speaker: 'bot', phase: 'roleplay', interrupted: true, text: "Yes, I can enrol if the monthly" },
    { index: 2, speaker: 'bot', phase: 'roleplay', interrupted: false, text: 'payment fits the amount we discussed.' },
    { index: 3, speaker: 'candidate', phase: 'roleplay', interrupted: false, text: 'Ava, shall we enrol?' },
  ];
  it('leaves legacy bytes exact, including omission of any extra properties', () => {
    expect(JSON.stringify(maskR1Turns(turns, 'Ava', 'legacy', [1, 2])))
      .toBe(JSON.stringify(maskR1Turns(turns, 'Ava')));
    expect(maskR1Turns(turns, 'Ava')[0].text).toBe(turns[0].text);
  });
  it('masks the entire referenced staged outcome and continuation, never candidate speech', () => {
    const masked = maskR1Turns(turns, 'Ava', 'staged_v1', [1, 2, 3]);
    expect(masked.slice(0, 2).map(t => t.text)).toEqual([R1_COMMITMENT_MASK, R1_COMMITMENT_MASK]);
    expect(masked[2].text).toBe('[CANDIDATE], shall we enrol?');
    expect(turns[0].text).toBe("Yes, I can enrol if the monthly");
  });
});

describe('S06 complete call map, spoken outcome masks and the review projection', () => {
  it('parses every worker fixture as a complete staged map, the final row winning over startup', () => {
    for (const name of ['enrolled', 'early_end', 'noisy'] as const) {
      const s = scenario(name);
      const parsed = parseR1CallMap(stagedRows(s.map), STAGED_SESSION);
      expect(parsed.status).toBe('complete');
      expect(parsed.map).toEqual(s.map);
      // A retried final post repeats the same row; startup after the final row changes nothing.
      const rows = stagedRows(s.map);
      expect(parseR1CallMap([rows[1], rows[0], rows[1]], STAGED_SESSION).status).toBe('complete');
    }
  });

  it('rejects a complete map that does not account for every stage, fact, family and move', () => {
    const base = scenario('enrolled').map;
    const without = (key: string) => { const copy: Record<string, unknown> = structuredClone(base); delete copy[key]; return copy; };
    const bad: unknown[] = [
      without('fact_summary'), without('moves'), without('enrolment'), without('score_evidence'),
      { ...base, fact_summary: [...(base.fact_summary as unknown[])].reverse() },
      { ...base, moves: (base.moves as unknown[]).slice(1) },
      { ...base, objection_summary: (base.objection_summary as Array<Record<string, unknown>>)
        .map((row, i) => (i === 0 ? { ...row, quote: 'no candidate text' } : row)) },
      { ...base, unreached_stages: ['finish'] },
      { ...base, events: (base.events as unknown[]).slice(0, -1) }, // the finish stage left open
      { ...base, enrolment: { ...(base.enrolment as object), outcome: 'maybe' } },
      { ...base, overflow_counts: { 'Bad Key': 1 } },
      { ...base, score_evidence: { ...(base.score_evidence as object), pricing_path: { status: 'met' } } },
    ];
    for (const map of bad) expect(parseR1CallMap(stagedRows(map), STAGED_SESSION).status).toBe('invalid');
    // Two different final maps for one attempt cannot both be the truth.
    const other = { ...base, judge: { requested: 1, applied: 0, report_only: 1, unsure: 0, timed_out: 0 } };
    expect(parseR1CallMap([...stagedRows(base), stagedRows(other)[1]], STAGED_SESSION).status).toBe('invalid');
  });

  it('lists the spoken outcome rows so the scorer never sees the first yes sentence', () => {
    const s = scenario('enrolled');
    const parsed = parseR1CallMap(stagedRows(s.map), STAGED_SESSION);
    const spoken = (s.map.enrolment as { spoken_turn_index: number }).spoken_turn_index;
    expect(r1SpokenOutcomeTurns(parsed.map)).toEqual([spoken]);
    expect(r1SpokenOutcomeTurns(null)).toEqual([]);
    const turns: R1Turn[] = s.turns.map((t) => ({ index: t.turn_index, speaker: t.speaker as 'bot' | 'candidate',
      phase: 'roleplay', interrupted: false, text: t.text }));
    expect(turns.find((t) => t.index === spoken)!.text).toMatch(/^Yes, I'd like to enrol/);
    const masked = maskR1Turns(turns, null, 'staged_v1', r1SpokenOutcomeTurns(parsed.map));
    expect(masked.find((t) => t.index === spoken)!.text).toBe(R1_COMMITMENT_MASK);
    expect(masked.map((t) => t.text).join(' ')).not.toMatch(/like to enrol/i);
  });

  it('projects verbatim quotes from this attempt only, and withholds or hides them as the rules say', () => {
    const s = scenario('noisy');
    const parsed = parseR1CallMap(stagedRows(s.map), STAGED_SESSION);
    const turns = rawTurns(s);
    const visible = projectR1CallMap(parsed, turns, STAGED_SESSION, { hideWords: false, withheld: false })!;
    expect(visible).toMatchObject({ session_id: STAGED_SESSION, mode: 'staged_v1', status: 'complete', withheld: false });
    expect(visible.quotes.length).toBeGreaterThan(0);
    for (const quote of visible.quotes) {
      const row = turns.find((t) => t.turn_index === quote.turn_index)!;
      expect(row.speaker).toBe('candidate');
      expect(Array.from(quote.quote.replace(/…$/u, '')).length).toBeLessThanOrEqual(R1_CALL_MAP_QUOTE_MAX_CHARS);
      if (!quote.clipped) expect(row.text).toContain(quote.quote);
    }
    const flag = visible.quotes.find((q) => visible.map!.events.find((e) => e.seq === q.seq)?.kind === 'red_flag');
    expect(flag?.whole_turn).toBe(true);
    // Another attempt's rows never supply a quote for this one.
    expect(projectR1CallMap(parsed, rawTurns(s, 'session-other'), STAGED_SESSION,
      { hideWords: false, withheld: false })!.quotes).toEqual([]);
    expect(projectR1CallMap(parsed, turns, STAGED_SESSION, { hideWords: true, withheld: false })!.quotes).toEqual([]);
    const withheld = projectR1CallMap(parsed, turns, STAGED_SESSION, { hideWords: false, withheld: true })!;
    expect(withheld.withheld).toBe(true);
    expect(withheld.quotes).toEqual([]);
    expect(new Set(withheld.map!.events.map((e) => e.kind))).toEqual(new Set(['stage_entered', 'stage_exited']));
    for (const key of ['enrolment', 'score_evidence', 'objection_summary', 'fact_summary', 'judge']) {
      expect(withheld.map).not.toHaveProperty(key);
    }
    expect(projectR1CallMap({ mode: 'legacy', status: 'legacy', map: null }, turns, STAGED_SESSION,
      { hideWords: false, withheld: false })).toBeNull();
    const invalid = projectR1CallMap({ mode: 'staged_v1', status: 'invalid', map: null }, turns, STAGED_SESSION,
      { hideWords: false, withheld: false })!;
    expect(invalid).toMatchObject({ status: 'invalid', map: null, quotes: [] });
  });

  it('clips long quotes on a word boundary and marks the ellipsis', () => {
    const long = `${'word '.repeat(60)}end`;
    const clipped = clipR1Quote(long);
    expect(clipped.clipped).toBe(true);
    expect(clipped.quote.endsWith('…')).toBe(true);
    expect(clipped.quote).toMatch(/word…$/);
    expect(clipR1Quote('short one')).toEqual({ quote: 'short one', clipped: false });
  });
});
