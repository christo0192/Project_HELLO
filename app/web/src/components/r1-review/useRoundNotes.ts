/**
 * One round's notes, read once for the Recording tab: the Notes panel lists them and the strip ticks
 * them. A failed read fails only the notes, and says so in their panel: the video and the transcript
 * carry on. `retry` reads again.
 *
 * A saved note needs no second read: the keeper has it, and it joins the answer by id. That holds
 * whichever panel pressed Save, and for a read that began before the save and answers without the note.
 *
 * M045 S14: read through the browser data cache (lib/query/r1.ts): the notes read in the last 15 seconds
 * show at once with no request; older ones show at once and are read again behind them. A note saved on
 * the review marks them stale (RecordingPanel), so a revisit reads them again.
 */
import { useCallback, useEffect, useMemo, useState, useSyncExternalStore } from 'react';
import type { Note, NoteListResponse } from '../../types';
import { heldAnswer, readR1RoundNotes, r1Keys } from '../../lib/query/r1';
import { useAppQueryClient, useQueryPrefix } from '../../lib/query/scope';
import type { NoteKeeper } from './noteKeeper';

export type RoundNotes =
  | { status: 'loading' }
  | { status: 'failed' }
  | { status: 'ready'; notes: readonly Note[] };

export function useRoundNotes(roundId: string, keeper: NoteKeeper) {
  const cache = useAppQueryClient();
  const prefix = useQueryPrefix();
  const key = useMemo(() => r1Keys.roundNotes(prefix, roundId), [prefix, roundId]);
  const [read, setRead] = useState<RoundNotes>(() => {
    const held = heldAnswer<NoteListResponse>(cache, key);
    return held ? { status: 'ready', notes: held.notes } : { status: 'loading' };
  });
  const [readKey, setReadKey] = useState(0);
  const saved = useSyncExternalStore(keeper.subscribe, keeper.saved);

  useEffect(() => {
    let live = true;
    readR1RoundNotes(cache, key, roundId, readKey > 0)
      .then(({ notes }) => {
        if (live) setRead({ status: 'ready', notes });
      })
      .catch(() => {
        if (live) setRead({ status: 'failed' });
      });
    return () => {
      live = false;
    };
  }, [roundId, readKey, cache, key]);

  const retry = useCallback(() => {
    setRead({ status: 'loading' });
    setReadKey((key) => key + 1);
  }, []);

  const state = useMemo<RoundNotes>(() => {
    if (read.status !== 'ready') return read;
    const listed = new Set(read.notes.map((note) => note.id));
    return { status: 'ready', notes: [...read.notes, ...saved.filter((note) => note.round_id === roundId && !listed.has(note.id))] };
  }, [read, roundId, saved]);

  return { state, retry };
}
