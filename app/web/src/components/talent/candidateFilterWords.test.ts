/** The Candidates filters in words: the one wording the chips and a bucket that fills itself share. */
import { describe, expect, it } from 'vitest';
import { candidateFilterWords, filterWordsLine, savedFilterWords } from './candidateFilterWords';
import { ruleSaveErrorWords } from '../../lib/buckets';

describe('candidateFilterWords', () => {
  it('words every filter in the chips\' order, with the chips\' words', () => {
    const words = candidateFilterWords({
      query: 'meera',
      groups: ['select'],
      added: { kind: 'preset', preset: '7d' },
      scored: { kind: 'range', from: '2026-12-01', to: '2026-12-05' },
      review: 'not_reviewed',
      job: { label: 'Sales Advisor' },
      lead: 'warm',
      bucket: { label: 'Bucket: Strong on APIs' },
      role: { title: 'Advisor Example' },
      statuses: ['screened'],
      recommendations: ['advance'],
      taDecisions: ['accepted'],
      rubric: [{ key: 'communication', name: 'Communication', levels: [4, 3] }],
      intakeType: [],
      resumeReview: [],
      arriving: true,
      assessed: true,
    });
    expect(words.map((w) => w.id.kind)).toEqual([
      'query', 'group', 'added', 'scored', 'review', 'job', 'lead', 'bucket', 'role', 'status', 'recommendation', 'ta', 'rubric', 'arriving', 'assessed',
    ]);
    expect(words.find((w) => w.id.kind === 'review')?.removeLabel).toBe('Remove filter: Review, Not reviewed');
    expect(filterWordsLine(words.filter((w) => ['added', 'job', 'status'].includes(w.id.kind)))).toBe(
      'Added: Last 7 days; Job: Sales Advisor; Status: Screened',
    );
  });

  it('a saved address is read by the page\'s own reader and named with what is known', () => {
    const line = filterWordsLine(
      savedFilterWords('?status=screened&job=aaaaaaaa-0000-4000-8000-000000000001&rubric=communication:4&ashby=paused', {
        jobLabel: () => 'Sales Advisor',
        rubricName: (key) => (key === 'communication' ? 'Communication' : undefined),
      }),
    );
    expect(line).toBe('Job: Sales Advisor; Paused jobs; Status: Screened; Communication: Excellent');
    // A name not known yet is never invented.
    expect(filterWordsLine(savedFilterWords('job=aaaaaaaa-0000-4000-8000-000000000001&role=r1'))).toBe('Job; Role');
  });

  it('0244: each ticked review priority is its own removable chip, after the TA decisions', () => {
    const words = candidateFilterWords({ taDecisions: ['pending'], taPriorities: ['high', 'low'] });
    expect(words.map((w) => w.label)).toEqual(['TA pending', 'High priority', 'Low priority']);
    expect(words[1]!.id).toEqual({ kind: 'priority', value: 'high' });
    expect(new Set(words.map((w) => w.key)).size).toBe(words.length);
    // A bucket's saved address never carries a priority, and none is worded from one.
    expect(filterWordsLine(savedFilterWords('?ta=pending&priority=high'))).toBe('TA pending');
  });

  it('0244: a refusal naming priority says it in words', () => {
    expect(ruleSaveErrorWords({ code: 'unsupported_filter', keys: ['priority'] })).toBe(
      'These filters cannot be saved in a bucket: Review priority. Remove it and try again.',
    );
  });
});
