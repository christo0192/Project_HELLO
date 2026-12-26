import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { createRecent } from '../integrations/plivo-callback/recent.js';

beforeEach(() => { vi.useFakeTimers(); });
afterEach(() => { vi.useRealTimers(); });

it('forgets after its time, and the oldest first when there are too many', () => {
  const r = createRecent<number>(1_000, 3);
  r.set('a', 1);
  vi.advanceTimersByTime(1_000);
  expect(r.get('a')).toBe(1);
  vi.advanceTimersByTime(1);
  expect(r.get('a')).toBeUndefined();
  for (const [i, id] of ['b', 'c', 'd'].entries()) r.set(id, i);
  r.set('b', 9);
  r.set('e', 4);
  expect(['b', 'c', 'd', 'e'].map(r.get)).toEqual([9, undefined, 2, 4]);
});
