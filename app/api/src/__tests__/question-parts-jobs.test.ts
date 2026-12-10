/**
 * The question-parts jobs: what is derived, when, and that nothing here can
 * touch a save. Fake store and fake provider: no database, no provider.
 */
import { describe, it, expect, vi, afterEach } from 'vitest';
import {
  asQuestionPartsPayload,
  BACKFILL_DEDUP_KEY,
  deriveMissing,
  engagementDedupKey,
  QUESTION_PARTS_QUEUE,
  roleDedupKey,
  runQuestionPartsJob,
  scheduleEngagementQuestionParts,
  scheduleRoleQuestionParts,
  setQuestionPartsQueueForTests,
  type QuestionPartsStore,
  type StoredPartsRow,
} from '../lib/question-parts-jobs.js';
import { questionTextHash, QuestionPartsProviderError, type DerivedRow } from '../lib/question-parts.js';
import { templateFingerprint } from '../lib/candidate-questions.js';
import {
  runCandidateQuestionsJob,
  type CandidateQuestionsStore,
} from '../lib/candidate-question-jobs.js';

const Q3 = 'In your most recent role, what was your average talk time, and how many calls did you handle each day to reach that average?';
const Q8 = 'What is your notice period?';

function fakeStore(over: Partial<QuestionPartsStore> = {}, rows = new Map<string, StoredPartsRow>()) {
  const written: Array<{ textHash: string; status: string; parts: unknown; errorReason: string | null }> = [];
  const store: QuestionPartsStore = {
    readRows: vi.fn(async (hashes: readonly string[]) => {
      const out = new Map<string, StoredPartsRow>();
      for (const h of hashes) if (rows.has(h)) out.set(h, rows.get(h)!);
      return out;
    }),
    writeRows: vi.fn(async (input) => {
      for (const r of input) {
        written.push(r);
        rows.set(r.textHash, { status: r.status, parts: r.parts });
      }
    }),
    roleQuestionTexts: vi.fn(async () => [Q3, Q8]),
    engagementQuestionTexts: vi.fn(async () => null),
    activeRoles: vi.fn(async () => []),
    defaultPlanTexts: vi.fn(async () => []),
    ...over,
  };
  return { store, written, rows };
}

/** A deriver stub: every text gets a single part. */
function singles() {
  return vi.fn(async (texts: readonly string[]): Promise<DerivedRow[]> => texts.map(() => ({ status: 'single' as const })));
}

afterEach(() => {
  setQuestionPartsQueueForTests(null);
  delete process.env.QUESTION_PARTS_AUTO;
});

describe('deriveMissing', () => {
  it('sends only texts with no row yet, once each, and writes one row per text', async () => {
    const { store, written } = fakeStore({}, new Map([[questionTextHash(Q8), { status: 'single', parts: null }]]));
    const derive = singles();
    const sent = await deriveMissing([Q3, Q8, `  ${Q3}  `], { store, model: 'm', derive });
    expect(sent).toBe(1);
    expect(derive).toHaveBeenCalledTimes(1);
    expect(derive.mock.calls[0][0]).toEqual([Q3]);
    expect(written).toEqual([expect.objectContaining({ textHash: questionTextHash(Q3), status: 'single', parts: null, errorReason: null })]);
  });

  it('batches at most 20 texts per request', async () => {
    const { store } = fakeStore();
    const derive = singles();
    const texts = Array.from({ length: 25 }, (_, i) => `What is thing number ${i}?`);
    expect(await deriveMissing(texts, { store, model: 'm', derive })).toBe(25);
    expect(derive.mock.calls.map((c) => c[0].length)).toEqual([20, 5]);
  });

  it('re-throws a provider fault, keeping the rows of the batches already written', async () => {
    const { store, written } = fakeStore();
    let call = 0;
    const derive = vi.fn(async (texts: readonly string[]) => {
      call += 1;
      if (call === 2) throw new QuestionPartsProviderError();
      return texts.map(() => ({ status: 'single' as const }));
    });
    const texts = Array.from({ length: 21 }, (_, i) => `What is thing number ${i}?`);
    await expect(deriveMissing(texts, { store, model: 'm', derive })).rejects.toBeInstanceOf(QuestionPartsProviderError);
    expect(written).toHaveLength(20);
  });

  it('stores ready parts and failed reasons as the deriver returned them', async () => {
    const { store, written } = fakeStore();
    const parts = [{ label: 'their average talk time', kind: 'figure' as const }, { label: 'how many calls they handled each day', kind: 'figure' as const }];
    const derive = vi.fn(async (): Promise<DerivedRow[]> => [{ status: 'ready', parts }, { status: 'failed', reason: 'gate_ungrounded' }]);
    await deriveMissing([Q3, Q8], { store, model: 'm', derive });
    expect(written[0]).toMatchObject({ status: 'ready', parts, errorReason: null });
    expect(written[1]).toMatchObject({ status: 'failed', parts: null, errorReason: 'gate_ungrounded' });
  });
});

describe('a failed row is retried after an hour (review V1)', () => {
  const NOW = Date.parse('2026-12-08T12:00:00.000Z');
  const ago = (ms: number) => new Date(NOW - ms).toISOString();
  const twoParts = [
    { label: 'their average talk time in their most recent role', kind: 'figure' as const },
    { label: 'how many calls they handled each day', kind: 'figure' as const },
  ];

  it('a fresh failed row is skipped (no provider call)', async () => {
    const { store } = fakeStore({}, new Map([[questionTextHash(Q3), { status: 'failed', parts: null, createdAt: ago(10 * 60_000) }]]));
    const derive = singles();
    expect(await deriveMissing([Q3], { store, model: 'm', derive, nowMs: () => NOW })).toBe(0);
    expect(derive).not.toHaveBeenCalled();
  });

  it('an old failed row is derived again, marked as a retry, and can become ready', async () => {
    const { store, written } = fakeStore({}, new Map([[questionTextHash(Q3), { status: 'failed', parts: null, createdAt: ago(61 * 60_000) }]]));
    const derive = vi.fn(async (): Promise<DerivedRow[]> => [{ status: 'ready', parts: twoParts }]);
    expect(await deriveMissing([Q3], { store, model: 'm', derive, nowMs: () => NOW })).toBe(1);
    expect(written[0]).toMatchObject({ textHash: questionTextHash(Q3), status: 'ready', retry: true });
  });

  it('ready and single rows are never sent again, however old', async () => {
    const { store } = fakeStore({}, new Map<string, StoredPartsRow>([
      [questionTextHash(Q3), { status: 'ready', parts: twoParts, createdAt: ago(30 * 24 * 3_600_000) }],
      [questionTextHash(Q8), { status: 'single', parts: null, createdAt: ago(30 * 24 * 3_600_000) }],
    ]));
    const derive = singles();
    expect(await deriveMissing([Q3, Q8], { store, model: 'm', derive, nowMs: () => NOW })).toBe(0);
    expect(derive).not.toHaveBeenCalled();
  });

  it('K8: a text with only an older version row is derived (a fresh insert, not a retry)', async () => {
    const { store, written } = fakeStore({}, new Map<string, StoredPartsRow>([
      [questionTextHash(Q3), { status: 'ready', parts: twoParts, version: 'qp2' }],
    ]));
    const derive = vi.fn(async (): Promise<DerivedRow[]> => [{ status: 'ready', parts: twoParts }]);
    expect(await deriveMissing([Q3], { store, model: 'm', derive, nowMs: () => NOW })).toBe(1);
    expect(written[0]).toMatchObject({ textHash: questionTextHash(Q3), status: 'ready', retry: false });
    // Once the current row exists it is never derived again.
    expect(await deriveMissing([Q3], { store, model: 'm', derive, nowMs: () => NOW })).toBe(0);
    expect(derive).toHaveBeenCalledTimes(1);
  });
});

describe('runQuestionPartsJob', () => {
  it('a role that no longer resolves is context_missing (no provider call)', async () => {
    const { store } = fakeStore({ roleQuestionTexts: vi.fn(async () => null) });
    const derive = singles();
    expect(await runQuestionPartsJob({ kind: 'role', roleId: 'r1' }, { store, model: 'm', derive })).toBe('context_missing');
    expect(derive).not.toHaveBeenCalled();
  });

  it('derives a role\'s new texts, then has nothing new on a second delivery', async () => {
    const { store } = fakeStore();
    const derive = singles();
    expect(await runQuestionPartsJob({ kind: 'role', roleId: 'r1' }, { store, model: 'm', derive })).toBe('derived');
    expect(await runQuestionPartsJob({ kind: 'role', roleId: 'r1' }, { store, model: 'm', derive })).toBe('nothing_new');
    expect(derive).toHaveBeenCalledTimes(1);
  });

  it('derives a ready candidate set\'s texts', async () => {
    const { store } = fakeStore({ engagementQuestionTexts: vi.fn(async () => ['Which tools did you use at Acme for reporting?']) });
    const derive = singles();
    expect(await runQuestionPartsJob({ kind: 'engagement', engagementId: 'e1' }, { store, model: 'm', derive })).toBe('derived');
  });

  it('the backfill queues one job per active role (keyed on its template) and derives the default plan', async () => {
    const { store } = fakeStore({
      activeRoles: vi.fn(async () => [{ roleId: 'r1', fingerprint: 'fnv1a32:00000001:2' }, { roleId: 'r2', fingerprint: 'fnv1a32:00000002:3' }]),
      defaultPlanTexts: vi.fn(async () => ['What are your expectations on CTC, and what\'s your notice period?']),
    });
    let scheduled = 0;
    const schedule = vi.fn(async (_payload: unknown, _key: string): Promise<void> => {
      scheduled += 1;
      if (scheduled > 1) throw new Error('one role failed to queue');
    });
    const derive = singles();
    expect(await runQuestionPartsJob({ kind: 'backfill' }, { store, model: 'm', derive, schedule })).toBe('backfill_scheduled');
    expect(schedule.mock.calls).toEqual([
      [{ kind: 'role', roleId: 'r1' }, roleDedupKey('r1', 'fnv1a32:00000001:2')],
      [{ kind: 'role', roleId: 'r2' }, roleDedupKey('r2', 'fnv1a32:00000002:3')],
    ]);
    expect(derive).toHaveBeenCalledTimes(1);
  });
});

describe('scheduling (never on a save\'s path)', () => {
  const TEMPLATE = [{ id: 'q1', question: Q3 }, { id: 'q2', question: Q8, mandatory: true }];

  it('switch off: no enqueue at all', async () => {
    const enqueue = vi.fn();
    setQuestionPartsQueueForTests({ enqueue });
    await scheduleRoleQuestionParts('r1', TEMPLATE);
    await scheduleEngagementQuestionParts('e1');
    expect(enqueue).not.toHaveBeenCalled();
  });

  it('switch on: one job keyed on the role AND its template', async () => {
    process.env.QUESTION_PARTS_AUTO = 'on';
    const enqueue = vi.fn().mockResolvedValue(undefined);
    setQuestionPartsQueueForTests({ enqueue });
    await scheduleRoleQuestionParts('r1', TEMPLATE);
    await scheduleEngagementQuestionParts('e1');
    expect(enqueue.mock.calls).toEqual([
      [QUESTION_PARTS_QUEUE, { kind: 'role', roleId: 'r1' }, { dedupKey: roleDedupKey('r1', templateFingerprint(TEMPLATE)), maxAttempts: 2 }],
      [QUESTION_PARTS_QUEUE, { kind: 'engagement', engagementId: 'e1' }, { dedupKey: engagementDedupKey('e1'), maxAttempts: 2 }],
    ]);
  });

  it('an empty template or a missing id queues nothing; a queue that throws never throws out', async () => {
    process.env.QUESTION_PARTS_AUTO = 'on';
    const enqueue = vi.fn().mockRejectedValue(new Error('queue down'));
    setQuestionPartsQueueForTests({ enqueue });
    await scheduleRoleQuestionParts('r1', []);
    await scheduleRoleQuestionParts(undefined, TEMPLATE);
    expect(enqueue).not.toHaveBeenCalled();
    await expect(scheduleRoleQuestionParts('r1', TEMPLATE)).resolves.toBeUndefined();
    await expect(scheduleEngagementQuestionParts('e1')).resolves.toBeUndefined();
  });

  it('the backfill key names the deriver version', () => {
    expect(BACKFILL_DEDUP_KEY).toBe('question-parts:backfill:qp3');
  });
});

describe('asQuestionPartsPayload', () => {
  it('reads only the three known shapes', () => {
    expect(asQuestionPartsPayload({ kind: 'role', roleId: 'r' })).toEqual({ kind: 'role', roleId: 'r' });
    expect(asQuestionPartsPayload({ kind: 'engagement', engagementId: 'e' })).toEqual({ kind: 'engagement', engagementId: 'e' });
    expect(asQuestionPartsPayload({ kind: 'backfill', extra: 1 })).toEqual({ kind: 'backfill' });
    for (const bad of [null, 'x', { kind: 'role' }, { kind: 'role', roleId: '' }, { kind: 'other' }]) {
      expect(asQuestionPartsPayload(bad)).toBeNull();
    }
  });
});

describe('the candidate-set job hands its engagement on, best effort', () => {
  it('a follow-up that throws never changes the job\'s outcome', async () => {
    const template = [{ id: 'q1', question: 'What does your current role involve day to day?', category: 'profile_relevance' as const }];
    const store: CandidateQuestionsStore = {
      loadContext: vi.fn().mockResolvedValue({
        engagementId: 'eng-1', roleId: 'role-1', engagementTerminal: false, roleTitle: 'Advisor', jd: null,
        requiredSkills: [], template, resume: {}, existing: null,
      }),
      currentTemplateFingerprint: vi.fn().mockResolvedValue(templateFingerprint(template)),
      writeReady: vi.fn().mockResolvedValue(undefined),
      writeFailed: vi.fn().mockResolvedValue(undefined),
    };
    const afterWrite = vi.fn().mockRejectedValue(new Error('queue down'));
    const outcome = await runCandidateQuestionsJob({ applicationLinkId: 'l1' }, {
      store, model: 'm', afterWrite,
      generate: vi.fn().mockResolvedValue({ questions: template, fingerprint: templateFingerprint(template), rewritten: { profile_relevance: 1, stability: 0 } }),
    });
    expect(outcome).toBe('generated');
    expect(afterWrite).toHaveBeenCalledWith('eng-1');
  });
});
