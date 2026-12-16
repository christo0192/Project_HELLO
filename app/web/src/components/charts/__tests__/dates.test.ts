/**
 * The one date format for charts and figure-adjacent dates: `d MMM` within
 * the year, `d MMM yyyy` otherwise, times `HH:mm`. Month names are fixed so
 * no locale can turn "Sep" into "Sept".
 */
import { describe, it, expect } from 'vitest';
import { countPerDay, formatDay, formatDayLabel, formatDayTime, formatRecentDay, RECENT_DAY_WINDOW_DAYS } from '../dates';

describe('formatDayLabel', () => {
  it('reads a calendar day as "d MMM", with no zero padding', () => {
    expect(formatDayLabel('2026-09-03')).toBe('3 Sep');
    expect(formatDayLabel('2026-12-31')).toBe('31 Dec');
  });

  it('returns an unreadable value unchanged rather than "NaN undefined"', () => {
    expect(formatDayLabel('09/03')).toBe('09/03');
    expect(formatDayLabel('2026-13-01')).toBe('2026-13-01');
  });
});

describe('formatDay / formatDayTime', () => {
  const now = new Date('2026-09-16T06:30:00Z');

  it('drops the year within the current year and keeps it otherwise', () => {
    expect(formatDay('2026-09-03T10:00:00Z', { now, timeZone: 'UTC' })).toBe('3 Sep');
    expect(formatDay('2025-09-03T10:00:00Z', { now, timeZone: 'UTC' })).toBe('3 Sep 2025');
  });

  it('formats a time as 24-hour HH:mm in the requested zone', () => {
    // 08:30 UTC is 14:00 in India.
    expect(formatDayTime('2026-09-16T08:30:00Z', { now, timeZone: 'Asia/Kolkata' })).toBe('16 Sep, 14:00');
    expect(formatDayTime('2026-09-16T00:05:00Z', { now, timeZone: 'UTC' })).toBe('16 Sep, 00:05');
  });

  it('is null, never "Invalid Date", for a missing or broken value', () => {
    expect(formatDay(null)).toBeNull();
    expect(formatDay('not a date')).toBeNull();
    expect(formatDayTime('')).toBeNull();
  });
});

describe('formatRecentDay', () => {
  const now = new Date('2026-12-16T06:30:00Z');
  const DAY = 86_400_000;
  const opts = { now, timeZone: 'UTC' };

  it('drops the year within the last ~11 months, across a new year too', () => {
    expect(formatRecentDay('2026-12-15T10:00:00Z', opts)).toBe('15 Dec');
    expect(formatRecentDay('2026-02-03T10:00:00Z', opts)).toBe('3 Feb');
    // January's view of December: last year's day, still recent, still no year.
    expect(formatRecentDay('2025-12-20T10:00:00Z', { now: new Date('2026-01-10T06:30:00Z'), timeZone: 'UTC' })).toBe('20 Dec');
  });

  it('writes an older day with a two-digit year', () => {
    expect(formatRecentDay('2025-12-15T10:00:00Z', opts)).toBe('15 Dec 25');
    expect(formatRecentDay('2025-01-03T10:00:00Z', opts)).toBe('3 Jan 25');
    expect(formatRecentDay('2009-05-28T10:00:00Z', opts)).toBe('28 May 09');
  });

  it('turns at the edge of the window, which is shorter than a year', () => {
    expect(RECENT_DAY_WINDOW_DAYS).toBeLessThan(365);
    const inside = new Date(now.getTime() - (RECENT_DAY_WINDOW_DAYS * DAY - 60_000));
    const outside = new Date(now.getTime() - (RECENT_DAY_WINDOW_DAYS * DAY + 60_000));
    expect(formatRecentDay(inside, opts)).toMatch(/^\d{1,2} [A-Z][a-z]{2}$/);
    expect(formatRecentDay(outside, opts)).toMatch(/^\d{1,2} [A-Z][a-z]{2} \d{2}$/);
  });

  it('allows a day ahead for clock skew, and no more', () => {
    expect(formatRecentDay('2026-12-16T20:00:00Z', opts)).toBe('16 Dec');
    expect(formatRecentDay('2026-12-20T10:00:00Z', opts)).toBe('20 Dec 26');
  });

  it('reads the day in the requested zone', () => {
    // 20:00 UTC on 14 Dec is already 15 Dec in India.
    expect(formatRecentDay('2026-12-14T20:00:00Z', { now, timeZone: 'Asia/Kolkata' })).toBe('15 Dec');
  });

  it('is null for a missing or broken value', () => {
    expect(formatRecentDay(null)).toBeNull();
    expect(formatRecentDay('not a date')).toBeNull();
  });
});

describe('countPerDay', () => {
  it('zero-fills every day in the window and labels it "d MMM"', () => {
    const now = new Date('2026-09-16T12:00:00Z');
    const series = countPerDay(
      [
        { created_at: '2026-09-16T01:00:00Z' },
        { created_at: '2026-09-16T09:00:00Z' },
        { created_at: '2026-09-14T09:00:00Z' },
        // Outside the window and unreadable: neither counted nor thrown on.
        { created_at: '2026-08-01T09:00:00Z' },
        { created_at: 'garbage' },
      ],
      3,
      now,
    );
    expect(series).toEqual([
      { label: '14 Sep', value: 1 },
      { label: '15 Sep', value: 0 },
      { label: '16 Sep', value: 2 },
    ]);
  });
});
