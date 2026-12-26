import { renderHook } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { IDLE, makeLive, makeSection, makeSource, makeVersion, rowOf } from '../test/botSourcesFixtures';
import { projectSource, readNews, sectionsGone, sectionsOn, usePollWhile, viewOf } from './bot-sources';

const JOB = '00000000-0000-4000-8000-00000000000a';

describe('sums of a source', () => {
  it('counts title and text of what is on, an emoji and a Devanagari sign as the database does', () => {
    expect(sectionsOn([makeSection({ title: 'ab', body: '\u{1F600}\u0915\u093F' }), makeSection({ use: false }), makeSection({ use: true, locked: true })])).toEqual({ on: 1, chars: 5 });
  });

  it('S1: this source leaves with its live text and joins with the new one, in the fullest pool it is read in', () => {
    const live = makeLive([makeSection({ title: 'a'.repeat(100), body: null })]);
    const pools = [
      { bot: 'christy' as const, job_mapping_id: null, chars: 1000 },
      { bot: 'christy' as const, job_mapping_id: JOB, chars: 5000 },
      { bot: 'lexy' as const, job_mapping_id: null, chars: 3000 },
    ];
    expect(projectSource(pools, rowOf(makeSource({ live })), 250)).toEqual({ bot: 'christy', job_mapping_id: JOB, chars: 5150 });
    expect(projectSource(pools, rowOf(makeSource({ live, bot: 'lexy' })), 250)).toEqual({ bot: 'lexy', job_mapping_id: null, chars: 3150 });
    // One job without a pool of its own reads what every job reads.
    expect(projectSource(pools, rowOf(makeSource({ bot: 'lexy', all_jobs: false, job_mapping_id: JOB })), 10)).toEqual({ bot: 'lexy', job_mapping_id: JOB, chars: 3010 });
    expect(projectSource([], rowOf(makeSource()), 10).chars).toBe(10);
  });

  it('S22: a live source is Ready while sources are off, and not used when its job is gone', () => {
    expect(viewOf({ status: 'live', job_removed: false }, true)).toBe('live');
    expect(viewOf({ status: 'live', job_removed: false }, false)).toBe('ready');
    expect(viewOf({ status: 'live', job_removed: true }, true)).toBe('job_removed');
    expect(viewOf({ status: 'later' as never, job_removed: false }, true)).toBe('unknown');
  });

  it('names the sections a bot reads now that the new text no longer has', () => {
    const live = makeLive([makeSection({ title: 'A' }), makeSection({ title: 'A' }), makeSection({ title: 'B', use: false }), makeSection({ title: 'C' })]);
    expect(sectionsGone(live, makeVersion([makeSection({ title: 'A' })]))).toEqual(['A', 'C']);
  });

  it('speaks of a reading only when it ended', () => {
    const reading = rowOf(makeSource({ status: 'reading', read: { ...IDLE, state: 'reading' } }));
    const review = rowOf(makeSource({ waiting: makeVersion([makeSection()]) }));
    expect(readNews(undefined, review)).toBeNull();
    expect(readNews(review, review)).toBeNull();
    expect(readNews(reading, reading)).toBeNull();
    expect(readNews(reading, review)).toBe('read');
    expect(readNews(reading, rowOf(makeSource({ live: makeLive([makeSection()]), waiting: makeVersion([makeSection()]) })))).toBe('changed');
    expect(readNews(reading, rowOf(makeSource({ live: makeLive([makeSection()]) })))).toBe('same');
    expect(readNews(reading, { ...review, status: 'failed', read: { ...IDLE, state: 'failed', code: 'too_slow' } })).toBe('failed');
  });
});

describe('usePollWhile', () => {
  beforeEach(() => void vi.useFakeTimers());
  afterEach(() => void vi.useRealTimers());

  it('asks every 5 seconds while something is being read, and never otherwise', async () => {
    const tick = vi.fn().mockResolvedValue(true);
    const { rerender, unmount } = renderHook(({ on }) => usePollWhile(on, tick), { initialProps: { on: false } });
    await vi.advanceTimersByTimeAsync(60_000);
    expect(tick).not.toHaveBeenCalled();
    rerender({ on: true });
    await vi.advanceTimersByTimeAsync(4_900);
    expect(tick).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(10_200);
    expect(tick).toHaveBeenCalledTimes(3);
    rerender({ on: false });
    await vi.advanceTimersByTimeAsync(60_000);
    expect(tick).toHaveBeenCalledTimes(3);
    rerender({ on: true });
    unmount();
    await vi.advanceTimersByTimeAsync(60_000);
    expect(tick).toHaveBeenCalledTimes(3);
  });

  it('asks less often while the server does not answer', async () => {
    const tick = vi.fn().mockResolvedValue(false);
    renderHook(() => usePollWhile(true, tick));
    await vi.advanceTimersByTimeAsync(5_000);
    expect(tick).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(9_900);
    expect(tick).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(200);
    expect(tick).toHaveBeenCalledTimes(2);
  });
});
