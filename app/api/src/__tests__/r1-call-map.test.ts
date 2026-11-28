import { describe, expect, it } from 'vitest';
import {
  parseR1CallMap, persistR1ExpectedMode, resolveR1EvidenceSpan,
  STAGED_CONTENT_SHA256, STAGED_CONTENT_VERSION, type R1ModeStore,
} from '../lib/r1/call-map.js';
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
