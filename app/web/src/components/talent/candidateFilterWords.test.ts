/** The Candidates filters in words: the one wording the chips and a bucket that fills itself share. */
import { describe, expect, it } from 'vitest';
import { candidateFilterWords, filterWordsLine, savedFilterWords } from './candidateFilterWords';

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
});
