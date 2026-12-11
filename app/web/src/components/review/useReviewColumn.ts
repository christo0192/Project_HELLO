/**
 * Where the Candidates list says each row's review state (owner, 2026-12-11).
 *
 * ONE rule: on a window 1060px and wider the state is its own "Review" column; narrower, the same words
 * sit on a line under the Status badge. With the Agent column gone the table, Review column included,
 * fits its panel from about 1035px (e2e measures it); 1060 keeps a margin for fonts that draw a little
 * wider. Below it the column would push the table into a sideways scroll, so the state moves into a cell
 * the reader sees anyway. On a phone the table scrolls sideways whatever it carries, and the line keeps
 * the state beside the status, as drawn.
 *
 * `matchMedia` absent (jsdom without a stub) reads as wide: the column is the richer view.
 */
import { useEffect, useState } from 'react';

export const REVIEW_COLUMN_QUERY = '(min-width: 1060px)';

function readMatch(): boolean {
  if (typeof window === 'undefined' || typeof window.matchMedia !== 'function') return true;
  return window.matchMedia(REVIEW_COLUMN_QUERY)?.matches ?? true;
}

/** True while the review state is its own column; false while it is a line under the Status badge. */
export function useReviewColumn(): boolean {
  const [wide, setWide] = useState(readMatch);
  useEffect(() => {
    if (typeof window === 'undefined' || typeof window.matchMedia !== 'function') return;
    const list = window.matchMedia(REVIEW_COLUMN_QUERY);
    if (!list) return;
    setWide(list.matches);
    const onChange = (event: MediaQueryListEvent) => setWide(event.matches);
    if (typeof list.addEventListener === 'function') {
      list.addEventListener('change', onChange);
      return () => list.removeEventListener('change', onChange);
    }
    // Older Safari and some test doubles only have the deprecated pair.
    list.addListener?.(onChange);
    return () => list.removeListener?.(onChange);
  }, []);
  return wide;
}
