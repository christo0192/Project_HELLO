/**
 * The Candidates list's selection for "Add to bucket": a map of candidate id to name, kept in the page's
 * own state (not the address). It survives page turns and filter changes by design, goes with "Clear"
 * and after an add, and is capped at one bucket's size.
 */

import { useCallback, useMemo, useRef, useState } from 'react';

/** A bucket holds this many candidates at most (DESIGN.md). */
export const BUCKET_SELECTION_CAP = 500;

export interface BucketSelection {
  ids: string[];
  size: number;
  has: (id: string) => boolean;
  /** Tick or untick one person. False when the cap stopped a tick. */
  toggle: (id: string, name: string) => boolean;
  /** Tick or untick the people on the page. Ticking stops at the cap; the return says whether all were taken. */
  setMany: (items: ReadonlyArray<{ id: string; name: string }>, on: boolean) => boolean;
  clear: () => void;
  /** The last tick the cap refused. */
  capped: boolean;
}

export function useBucketSelection(): BucketSelection {
  const [picked, setPickedState] = useState<ReadonlyMap<string, string>>(() => new Map());
  const [capped, setCapped] = useState(false);
  // The latest map, so two quick ticks in one render both count.
  const latest = useRef<ReadonlyMap<string, string>>(picked);

  const commit = useCallback((next: ReadonlyMap<string, string>, refused: boolean) => {
    latest.current = next;
    setPickedState(next);
    setCapped(refused);
  }, []);

  const toggle = useCallback(
    (id: string, name: string) => {
      const next = new Map(latest.current);
      if (next.has(id)) {
        next.delete(id);
        commit(next, false);
        return true;
      }
      if (next.size >= BUCKET_SELECTION_CAP) {
        setCapped(true);
        return false;
      }
      next.set(id, name);
      commit(next, false);
      return true;
    },
    [commit],
  );

  const setMany = useCallback(
    (items: ReadonlyArray<{ id: string; name: string }>, on: boolean) => {
      const next = new Map(latest.current);
      let all = true;
      for (const item of items) {
        if (!on) next.delete(item.id);
        else if (next.has(item.id)) continue;
        else if (next.size >= BUCKET_SELECTION_CAP) all = false;
        else next.set(item.id, item.name);
      }
      commit(next, !all);
      return all;
    },
    [commit],
  );

  const clear = useCallback(() => commit(new Map(), false), [commit]);

  const has = useCallback((id: string) => picked.has(id), [picked]);
  const ids = useMemo(() => [...picked.keys()], [picked]);

  return { ids, size: picked.size, has, toggle, setMany, clear, capped };
}
