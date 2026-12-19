/**
 * Independent tests (Lexy vision PR 2, brief `pr2-api-utterances.md`): the utterance rows as the third
 * exclusion input, and the promise that with zero utterance rows and no count everything is exactly as
 * before.
 *
 *  1. The pure helper (`withoutR1IntegrityTurns`, `r1IntegrityExcludedTurns`): each utterance row leaves
 *     out only ITS OWN speaker's turn at its index; malformed rows are skipped without throwing;
 *     duplicates are harmless; interventions, utterances and the frozen-line backstop work together;
 *     the input is never modified; and omitting the third argument is identical to passing none.
 *  2. The real assessment: utterance rows leave the right turns out of the scorer's prompt, and a run
 *     with no utterance rows and no count stores byte-for-byte the same assessment, calls the same
 *     RPCs and sends the same prompts whether the table is absent, empty, or the count is 0.
 *  3. `r1IntegrityUtteranceCount` picks the same session_facts row as the administration-log parser.
 */
import { describe, expect, it, vi } from 'vitest';
import { ROUND_ID, SESSION_ID, baseTables, createFakeDb, happyRpc, type Row, type Tables } from './support/r1-fake-db.js';
import { cleanLogRows, interviewRows, modelAnswer } from './support/r1-scorer.js';
import { runR1Assessment } from '../services/r1-assessment.js';
import { R1_METRICS } from '../lib/r1/rubric.js';
import {
  R1_INTEGRITY_UTTERANCE_COLUMNS,
  r1IntegrityExcludedTurns,
  r1IntegrityUtteranceCount,
  withoutR1IntegrityTurns,
} from '../lib/r1/meet/integrity/scoring-exclusion.js';
import { R1_INTEGRITY_BACKSTOP_TEXTS, R1_INTEGRITY_LINES } from '../lib/r1/meet/integrity/lines.js';
import { parseR1AdministrationLog, type R1AdminLogRow } from '../lib/r1/admin-log.js';
import type { R1TurnRow } from '../lib/r1/transcript.js';

type Turn = { turn_index: unknown; speaker: unknown; text: unknown; tag?: string };

const t = (turn_index: unknown, speaker: unknown, text: unknown, tag?: string): Turn => ({ turn_index, speaker, text, ...(tag ? { tag } : {}) });
const indexes = (rows: readonly Turn[]) => rows.map((row) => `${String(row.speaker)}:${String(row.turn_index)}`);

describe('the helper: each utterance leaves out only its own speaker\'s turn', () => {
  // One turn counter per session, but a fake transcript where BOTH speakers hold index 5 and 6 shows
  // that the speaker, not only the index, decides.
  const transcript: Turn[] = [
    t(4, 'bot', 'What would make this worth it for you?'),
    t(5, 'bot', 'Hey, I lost you on camera for a second.'),
    t(5, 'candidate', 'Sorry, my laptop slid.'),
    t(6, 'candidate', 'It is the price, mostly.'),
    t(6, 'bot', 'Mm-hm.'),
    t(7, 'candidate', 'Can I pay monthly?'),
  ];

  it('a bot utterance removes the bot turn at its index and keeps the candidate turn at the same index', () => {
    expect(indexes(withoutR1IntegrityTurns(transcript, [], [{ speaker: 'bot', transcript_turn_index: 5 }])))
      .toEqual(['bot:4', 'candidate:5', 'candidate:6', 'bot:6', 'candidate:7']);
  });

  it('a candidate utterance removes the candidate turn at its index and keeps the bot turn at the same index', () => {
    expect(indexes(withoutR1IntegrityTurns(transcript, [], [{ speaker: 'candidate', transcript_turn_index: 6 }])))
      .toEqual(['bot:4', 'bot:5', 'candidate:5', 'bot:6', 'candidate:7']);
  });

  it('a bot utterance pointing at a candidate-only index, and a candidate utterance at a bot-only index, remove nothing', () => {
    const rows = [{ speaker: 'bot', transcript_turn_index: 7 }, { speaker: 'candidate', transcript_turn_index: 4 }];
    expect(withoutR1IntegrityTurns(transcript, [], rows)).toEqual(transcript);
  });

  it('an index with no transcript turn removes nothing', () => {
    expect(withoutR1IntegrityTurns(transcript, [], [{ speaker: 'bot', transcript_turn_index: 99 }])).toEqual(transcript);
  });

  it('duplicates (in one read, or the same row twice) are harmless', () => {
    const one = withoutR1IntegrityTurns(transcript, [], [{ speaker: 'bot', transcript_turn_index: 5 }]);
    const many = withoutR1IntegrityTurns(transcript, [], Array(5).fill({ speaker: 'bot', transcript_turn_index: 5 }));
    expect(many).toEqual(one);
  });

  it('kept rows are the same objects in the same order; the inputs are not modified', () => {
    const frozenTranscript = Object.freeze(transcript.map((row) => Object.freeze({ ...row })));
    const utterances = Object.freeze([Object.freeze({ speaker: 'candidate', transcript_turn_index: 5 })]);
    const interventions = Object.freeze([Object.freeze({ line_turn_index: 4, reply_turn_indexes: Object.freeze([7]) })]);
    const kept = withoutR1IntegrityTurns(frozenTranscript, interventions, utterances);
    expect(kept.every((row) => frozenTranscript.includes(row))).toBe(true);
    expect(indexes(kept)).toEqual(['bot:5', 'candidate:6', 'bot:6']);
    expect(frozenTranscript).toHaveLength(6);
  });

  it('extra columns on a row (kind, text, flag) change nothing: only speaker and index are read', () => {
    const plain = withoutR1IntegrityTurns(transcript, [], [{ speaker: 'bot', transcript_turn_index: 5 }]);
    const rich = withoutR1IntegrityTurns(transcript, [], [{
      speaker: 'bot', transcript_turn_index: 5, kind: 'candidate_held', text: 'It is the price, mostly.', flag_id: 'x',
    }]);
    expect(rich).toEqual(plain);
    // A0 P5 (0224): `episode_id` groups the held rows for the per-kind cap; still never the text.
    expect(R1_INTEGRITY_UTTERANCE_COLUMNS.split(',').sort()).toEqual(['episode_id', 'speaker', 'transcript_turn_index']);
  });
});

describe('the helper: malformed utterance rows are skipped without throwing', () => {
  const transcript: Turn[] = [t(0, 'bot', 'Hello.'), t(1, 'candidate', 'Hi.'), t(2, 'bot', 'Ready?'), t(3, 'candidate', 'Yes.')];
  const malformed: Array<[string, unknown]> = [
    ['null row', null],
    ['undefined row', undefined],
    ['a number', 3],
    ['a string', 'bot:2'],
    ['an array', ['bot', 2]],
    ['missing index', { speaker: 'bot' }],
    ['null index', { speaker: 'bot', transcript_turn_index: null }],
    ['string index', { speaker: 'bot', transcript_turn_index: '2' }],
    ['negative index', { speaker: 'candidate', transcript_turn_index: -1 }],
    ['non-integer index', { speaker: 'candidate', transcript_turn_index: 1.5 }],
    ['NaN index', { speaker: 'bot', transcript_turn_index: Number.NaN }],
    ['infinite index', { speaker: 'bot', transcript_turn_index: Number.POSITIVE_INFINITY }],
    ['unsafe integer index', { speaker: 'bot', transcript_turn_index: 2 ** 53 }],
    ['boolean index', { speaker: 'bot', transcript_turn_index: true }],
    ['missing speaker', { transcript_turn_index: 2 }],
    ['unknown speaker', { speaker: 'learner', transcript_turn_index: 2 }],
    ['upper-case speaker', { speaker: 'BOT', transcript_turn_index: 2 }],
    ['speaker with spaces', { speaker: ' bot ', transcript_turn_index: 2 }],
    ['the old column name', { speaker: 'bot', turn_index: 2 }],
  ];

  for (const [label, row] of malformed) {
    it(`${label}: nothing left out, no throw`, () => {
      expect(() => withoutR1IntegrityTurns(transcript, [], [row])).not.toThrow();
      expect(withoutR1IntegrityTurns(transcript, [], [row])).toEqual(transcript);
      expect(r1IntegrityExcludedTurns(null, [row])).toEqual({ bot: new Set(), candidate: new Set() });
    });
  }

  it('one good row among malformed ones still applies', () => {
    const rows = [...malformed.map(([, row]) => row), { speaker: 'candidate', transcript_turn_index: 3 }];
    expect(indexes(withoutR1IntegrityTurns(transcript, [], rows))).toEqual(['bot:0', 'candidate:1', 'bot:2']);
  });

  it('index 0 is a real index', () => {
    expect(indexes(withoutR1IntegrityTurns(transcript, [], [{ speaker: 'bot', transcript_turn_index: 0 }])))
      .toEqual(['candidate:1', 'bot:2', 'candidate:3']);
  });
});

describe('the helper: interventions, utterances and the backstop together', () => {
  const backstop = R1_INTEGRITY_BACKSTOP_TEXTS[0]!;
  const transcript: Turn[] = [
    t(10, 'bot', 'Tell me about your last role.'),
    t(11, 'bot', R1_INTEGRITY_LINES.face_absent),            // intervention line (index)
    t(12, 'candidate', 'Sorry, camera.'),                     // intervention held reply
    t(13, 'bot', 'Are you still with me? I cannot see you.'), // utterance (bot), generated text
    t(14, 'candidate', 'One sec, adjusting.'),                // utterance (candidate held)
    t(15, 'bot', `  ${backstop}  `),                          // backstop only (no report)
    t(16, 'candidate', 'I led a team of five.'),
    t(17, 'bot', 'Thank you.'),
  ];
  const interventions = [{ line_turn_index: 11, reply_turn_indexes: [12] }];
  const utterances = [{ speaker: 'bot', transcript_turn_index: 13 }, { speaker: 'candidate', transcript_turn_index: 14 }];

  it('all three sources apply at once; nothing else is touched', () => {
    expect(indexes(withoutR1IntegrityTurns(transcript, interventions, utterances))).toEqual(['bot:10', 'candidate:16', 'bot:17']);
  });

  it('each source alone leaves out exactly its own turns (plus the backstop, which always applies)', () => {
    expect(indexes(withoutR1IntegrityTurns(transcript, interventions))).toEqual(['bot:10', 'bot:13', 'candidate:14', 'candidate:16', 'bot:17']);
    expect(indexes(withoutR1IntegrityTurns(transcript, [], utterances))).toEqual(['bot:10', 'candidate:12', 'candidate:16', 'bot:17']);
    // Note: index 11 is ALSO a frozen line, so the backstop removes it with no report at all.
    expect(indexes(withoutR1IntegrityTurns(transcript, null, null))).toEqual(['bot:10', 'candidate:12', 'bot:13', 'candidate:14', 'candidate:16', 'bot:17']);
  });

  it('the backstop never touches a candidate who repeats Lexy\'s exact words', () => {
    const echo = [t(1, 'candidate', backstop)];
    expect(withoutR1IntegrityTurns(echo, [], [])).toEqual(echo);
  });

  it('an utterance does not make a candidate turn at a bot utterance index disappear via the intervention lists either', () => {
    const kept = withoutR1IntegrityTurns(transcript, [{ line_turn_index: 16, reply_turn_indexes: [] }], [{ speaker: 'bot', transcript_turn_index: 16 }]);
    expect(indexes(kept)).toContain('candidate:16');
  });
});

describe('the helper: the third argument omitted is identical to none', () => {
  const backstop = R1_INTEGRITY_BACKSTOP_TEXTS[R1_INTEGRITY_BACKSTOP_TEXTS.length - 1]!;
  const transcripts: Turn[][] = [
    interviewRows() as unknown as Turn[],
    [t(1, 'bot', backstop), t(2, 'candidate', 'ok'), t(3, 'bot', 'next')],
    [],
  ];
  const interventionSets: unknown[] = [undefined, null, [], [{ line_turn_index: 1, reply_turn_indexes: [2] }], [null, 'x']];

  it('for every transcript and intervention set: omitted, undefined, null and [] give the same rows (same objects)', () => {
    for (const rows of transcripts) {
      for (const interventions of interventionSets) {
        const base = withoutR1IntegrityTurns(rows, interventions as never);
        for (const third of [undefined, null, []] as const) {
          const out = withoutR1IntegrityTurns(rows, interventions as never, third);
          expect(out).toEqual(base);
          expect(out.length).toBe(base.length);
          out.forEach((row, i) => expect(row).toBe(base[i]));
        }
        expect(r1IntegrityExcludedTurns(interventions as never)).toEqual(r1IntegrityExcludedTurns(interventions as never, []));
      }
    }
  });

  it('a transcript with no integrity at all comes back as the same rows', () => {
    const plain = interviewRows();
    const out = withoutR1IntegrityTurns(plain, [], []);
    expect(out).toHaveLength(plain.length);
    out.forEach((row, i) => expect(row).toBe(plain[i]));
  });
});

describe('the count: the same session_facts row the administration-log parser treats as latest', () => {
  const facts = (at: string, payload: Record<string, unknown>): R1AdminLogRow =>
    ({ event_type: 'session_facts', turn_index: null, family_id: null, payload, created_at: at } as R1AdminLogRow);

  const cases: Array<[string, R1AdminLogRow[]]> = [
    ['in order', [facts('2026-10-06T10:00:00Z', { roleplay_seconds: 100, integrity_utterances: 1 }), facts('2026-10-06T10:05:00Z', { roleplay_seconds: 200, integrity_utterances: 2 })]],
    ['reversed', [facts('2026-10-06T10:05:00Z', { roleplay_seconds: 200, integrity_utterances: 2 }), facts('2026-10-06T10:00:00Z', { roleplay_seconds: 100, integrity_utterances: 1 })]],
    ['a tie', [facts('2026-10-06T10:00:00Z', { roleplay_seconds: 100, integrity_utterances: 1 }), facts('2026-10-06T10:00:00Z', { roleplay_seconds: 200, integrity_utterances: 2 })]],
    ['PostgREST precision (whole vs fractional second)', [facts('2026-10-06T10:00:00+00:00', { roleplay_seconds: 100, integrity_utterances: 1 }), facts('2026-10-06T10:00:00.5+00:00', { roleplay_seconds: 200, integrity_utterances: 2 })]],
  ];

  for (const [label, rows] of cases) {
    it(`${label}: the count comes from the row whose facts the parser keeps`, () => {
      const parsed = parseR1AdministrationLog(rows);
      const count = r1IntegrityUtteranceCount(rows);
      // roleplay_seconds 100 <-> count 1, 200 <-> count 2.
      expect(count).toBe(parsed.facts?.roleplaySeconds === 100 ? 1 : 2);
    });
  }

  it('other event types never supply a count, and a session_facts row without one is null', () => {
    const rows = [
      { event_type: 'time_cue', turn_index: null, family_id: null, payload: { integrity_utterances: 9 }, created_at: '2026-10-06T10:09:00Z' },
      facts('2026-10-06T10:00:00Z', { roleplay_seconds: 1 }),
    ] as R1AdminLogRow[];
    expect(r1IntegrityUtteranceCount(rows)).toBeNull();
    expect(r1IntegrityUtteranceCount([facts('2026-10-06T10:00:00Z', { integrity_utterances: 2 ** 53 })])).toBeNull();
    expect(r1IntegrityUtteranceCount([{ event_type: 'session_facts', payload: null } as unknown as R1AdminLogRow])).toBeNull();
    expect(r1IntegrityUtteranceCount([null, 1, 'x'] as never)).toBeNull();
    expect(r1IntegrityUtteranceCount([facts('2026-10-06T10:00:00Z', { integrity_utterances: 0 })])).toBe(0);
  });
});

describe('through the real assessment', () => {
  const NOW = new Date('2026-10-06T10:30:00Z');
  const base = interviewRows();
  const scores = Object.fromEntries(R1_METRICS.map((metric) => [metric.key, 3]));
  const prompts = (calls: unknown[][]) => calls.map((call) => String(call[0]).replace(/R1 TRANSCRIPT [0-9a-f]+\]/g, 'R1 TRANSCRIPT <tag>]'));

  function tablesFor(turns: readonly R1TurnRow[], opts: { count?: number; utterances?: Row[] | 'absent' } = {}): Tables {
    const tables = baseTables();
    tables.transcript_turns = turns.map((row) => ({ ...row, session_id: SESSION_ID, is_gate: false }));
    tables.r1_admin_log = cleanLogRows().map((row) => ({
      ...row, session_id: SESSION_ID, round_id: ROUND_ID,
      ...(row.event_type === 'session_facts' && opts.count !== undefined
        ? { payload: { ...(row.payload as Record<string, unknown>), integrity_utterances: opts.count } } : {}),
    }));
    if (opts.utterances !== 'absent') tables.r1_integrity_utterances = opts.utterances ?? [];
    return tables;
  }

  async function run(tables: Tables, answerRows: readonly R1TurnRow[] = base) {
    const db = createFakeDb(tables, happyRpc());
    const infer = vi.fn(async (_prompt: string) => modelAnswer(answerRows, scores));
    const sleep = vi.fn(async (_ms: number) => undefined);
    const result = await runR1Assessment(SESSION_ID, { client: db.client, infer, now: () => NOW, sleep });
    return { db, infer, sleep, result };
  }

  /** The stored rows as JSON text, with the fake's generated ids and times normalised. */
  const text = (value: unknown): string => JSON.stringify(value, (key, inner: unknown) => {
    if (key === 'id' || key === 'created_at') return undefined;
    return typeof inner === 'string' && /^assessments-\d+$/.test(inner) ? 'A' : inner;
  });

  it('zero rows and no count: table absent, table empty and count 0 store byte-identical assessments, RPCs, prompts and results', async () => {
    const absent = await run(tablesFor(base, { utterances: 'absent' }));
    const empty = await run(tablesFor(base));
    const zero = await run(tablesFor(base, { count: 0 }));
    for (const other of [empty, zero]) {
      expect(text(other.db.tables.assessments)).toBe(text(absent.db.tables.assessments));
      expect(text(other.db.rpcCalls)).toBe(text(absent.db.rpcCalls));
      expect(text(other.result)).toBe(text(absent.result));
      expect(prompts(other.infer.mock.calls)).toEqual(prompts(absent.infer.mock.calls));
      expect(other.sleep).not.toHaveBeenCalled();
    }
    // Nothing integrity-shaped is written anywhere in the stored row.
    expect(text(absent.db.tables.assessments)).not.toContain('integrity');
  });

  it('a bot utterance leaves her line out of the prompt; a candidate utterance leaves the held turn out; neighbours stay', async () => {
    const herLine = 'Hey, it looks like your camera dropped for a moment there.';
    const held = 'Sorry about that, my cat walked across the keyboard just now.';
    const kept = 'Before that happened I was explaining the monthly payment plan.';
    const last = base[base.length - 1]!.turn_index;
    const turns: R1TurnRow[] = [
      ...base,
      { turn_index: last + 1, speaker: 'bot', phase: 'wrapup', text: herLine, interrupted: false },
      { turn_index: last + 2, speaker: 'candidate', phase: 'wrapup', text: held, interrupted: false },
      { turn_index: last + 3, speaker: 'candidate', phase: 'wrapup', text: kept, interrupted: false },
    ];
    const utterances = [
      { session_id: SESSION_ID, round_id: ROUND_ID, speaker: 'bot', transcript_turn_index: last + 1, kind: 'face_first', text: 'stored copy' },
      { session_id: SESSION_ID, round_id: ROUND_ID, speaker: 'candidate', transcript_turn_index: last + 2, kind: 'candidate_held' },
      // The same index as the kept candidate turn, but for the OTHER speaker: it must not remove it.
      { session_id: SESSION_ID, round_id: ROUND_ID, speaker: 'bot', transcript_turn_index: last + 3, kind: 'face_ack', text: 'stored copy' },
    ];
    const { infer, db, sleep } = await run(tablesFor(turns, { count: 3, utterances }));
    expect(infer).toHaveBeenCalled();
    for (const prompt of infer.mock.calls.map((call) => String(call[0]))) {
      expect(prompt).not.toContain(herLine);
      expect(prompt).not.toContain(held);
      expect(prompt).toContain(kept);
      expect(prompt).not.toContain('stored copy');
    }
    expect(sleep).not.toHaveBeenCalled();
    expect(db.tables.assessments![0]!.raw.r1).not.toHaveProperty('integrity_exclusion');
    // The transcript itself is untouched (rows are only left out of the scorer input).
    expect(db.tables.transcript_turns).toHaveLength(turns.length);
  });

  it('utterances that point only at indexes the transcript lacks give the same prompts as no utterances', async () => {
    const control = await run(tablesFor(base));
    const far = [{ session_id: SESSION_ID, round_id: ROUND_ID, speaker: 'candidate', transcript_turn_index: 90_000, kind: 'candidate_held' }];
    const withFar = await run(tablesFor(base, { count: 1, utterances: far }));
    expect(prompts(withFar.infer.mock.calls)).toEqual(prompts(control.infer.mock.calls));
    expect(text(withFar.db.tables.assessments)).toBe(text(control.db.tables.assessments));
  });

  it('another session\'s utterance rows are never applied', async () => {
    const candidateTurn = base.find((row) => row.speaker === 'candidate' && row.phase === 'roleplay')!;
    const foreign = [{ session_id: '40000000-0000-4000-8000-0000000000ff', round_id: ROUND_ID, speaker: 'candidate', transcript_turn_index: candidateTurn.turn_index, kind: 'candidate_held' }];
    const { infer } = await run(tablesFor(base, { utterances: foreign }));
    for (const prompt of infer.mock.calls.map((call) => String(call[0]))) expect(prompt).toContain(candidateTurn.text.slice(10, 50));
  });
});
