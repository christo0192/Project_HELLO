import { describe, expect, it } from 'vitest';
import { cannotJudgeBasis, computeConfidence, mustSayCannotJudge, type ConfidenceInput } from '../confidence.js';
import { OWN_JSONB_LIMITS, pgJsonbOctets } from '../limits.js';

const ideal: ConfidenceInput = {
  sessionCompleted: true,
  evidenceAnswered: 5,
  evidencePlanned: 5,
  substantiveCandidateTurns: 8,
  transcriptCut: false,
  scorerPartial: false,
  scorerStatus: 'complete',
  decisive: [{ id: 'criterion:night_shift_ok', verifiedQuotes: 1 }, { id: 'metric:communication', verifiedQuotes: 2 }],
  quotesKept: 5,
  quotesDropped: 0,
};
const conf = (over: Partial<ConfidenceInput>): string => computeConfidence({ ...ideal, ...over }).confidence;

describe('confidence rules (design A3)', () => {
  it('is high when every condition holds', () => {
    expect(conf({})).toBe('high');
  });

  it('a cut transcript, a session that did not complete, or a partial scorer row each stop it at medium', () => {
    expect(conf({ transcriptCut: true })).toBe('medium');
    expect(conf({ sessionCompleted: false })).toBe('medium');
    expect(conf({ scorerPartial: true })).toBe('medium');
    expect(conf({ scorerStatus: 'incomplete_evidence' })).toBe('medium');
  });

  it('the answered ratio: 0.8 is high, 0.6 is medium, below 0.6 is low', () => {
    expect(conf({ evidenceAnswered: 4, evidencePlanned: 5 })).toBe('high');
    expect(conf({ evidenceAnswered: 79, evidencePlanned: 100 })).toBe('medium');
    expect(conf({ evidenceAnswered: 3, evidencePlanned: 5 })).toBe('medium');
    expect(conf({ evidenceAnswered: 59, evidencePlanned: 100 })).toBe('low');
    expect(conf({ evidenceAnswered: 2, evidencePlanned: 5 })).toBe('low');
  });

  it('with no plan it counts substantive turns instead: 6 high, 4 medium, fewer low', () => {
    const noPlan = { evidenceAnswered: null, evidencePlanned: null };
    expect(conf({ ...noPlan, substantiveCandidateTurns: 6 })).toBe('high');
    expect(conf({ ...noPlan, substantiveCandidateTurns: 5 })).toBe('medium');
    expect(conf({ ...noPlan, substantiveCandidateTurns: 4 })).toBe('medium');
    expect(conf({ ...noPlan, substantiveCandidateTurns: 3 })).toBe('low');
    expect(conf({ evidenceAnswered: 0, evidencePlanned: 0, substantiveCandidateTurns: 6 })).toBe('high');
  });

  it('a decisive item without a verified quote stops it at medium; with two thirds covered it stays medium, with fewer it is low', () => {
    const d = (n: number): ConfidenceInput['decisive'] => Array.from({ length: 3 }, (_, i) => ({ id: `criterion:k${i}`, verifiedQuotes: i < n ? 1 : 0 }));
    expect(conf({ decisive: d(3) })).toBe('high');
    expect(conf({ decisive: d(2) })).toBe('medium');
    expect(conf({ decisive: d(1) })).toBe('low');
    expect(conf({ decisive: [] })).toBe('high');
  });

  it('more than 20% of the quotes dropped forces low, whatever else holds; exactly 20% does not', () => {
    expect(conf({ quotesKept: 4, quotesDropped: 1 })).toBe('high');
    expect(conf({ quotesKept: 4, quotesDropped: 2 })).toBe('low');
    expect(conf({ quotesKept: 0, quotesDropped: 3, decisive: [] })).toBe('low');
    expect(conf({ quotesKept: 79, quotesDropped: 21 })).toBe('low');
    expect(conf({ quotesKept: 80, quotesDropped: 20 })).toBe('high');
  });

  it('returns the basis that explains it, small enough to store', () => {
    const r = computeConfidence({ ...ideal, transcriptCut: true });
    expect(r.basis).toMatchObject({
      rules_version: 1, session_completed: true, answered_ratio: 1, substantive_turns: 8, transcript_cut: true,
      decisive_total: 2, decisive_with_quote: 2, quotes_kept: 5, quotes_dropped: 0, dropped_share: 0, result: 'medium',
    });
    expect(r.basis.high.transcript_whole).toBe(false);
    expect(r.basis.medium.answered).toBe(true);
    expect(pgJsonbOctets(r.basis)).toBeLessThan(OWN_JSONB_LIMITS.confidenceBasis / 2);
  });
});

describe('"must say cannot judge" before any model work', () => {
  const ok = { hasTranscript: true, channel: 'phone' as const, substantiveCandidateTurns: 3 };
  it('fewer than 3 substantive answers, no transcript, or not a phone screening', () => {
    expect(mustSayCannotJudge(ok)).toBeNull();
    expect(mustSayCannotJudge({ ...ok, substantiveCandidateTurns: 2 })).toBe('too_little_speech');
    expect(mustSayCannotJudge({ ...ok, hasTranscript: false, substantiveCandidateTurns: 0 })).toBe('no_transcript');
    expect(mustSayCannotJudge({ ...ok, channel: 'r1' })).toBe('not_phone');
    expect(mustSayCannotJudge({ ...ok, channel: 'other' })).toBe('not_phone');
  });
  it('the basis of a cannot-judge review is low and carries its reason', () => {
    const r = cannotJudgeBasis('precheck:too_little_speech', { sessionCompleted: true, evidenceAnswered: 1, evidencePlanned: 5, substantiveCandidateTurns: 1, transcriptCut: false, scorerPartial: false, scorerStatus: 'complete' });
    expect(r.confidence).toBe('low');
    expect(r.basis).toMatchObject({ result: 'low', cannot_judge_reason: 'precheck:too_little_speech' });
  });
});
