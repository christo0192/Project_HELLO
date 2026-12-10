/**
 * One phone screening's notes (0171), read once for its Notes tab: the R1 round read
 * (`useRoundNotes`), keyed by the session. A failed read fails only the notes, and says so in their panel.
 *
 * A saved note needs no second read: the keeper has it, and it joins the answer by id.
 */
import { useCallback, useEffect, useMemo, useState, useSyncExternalStore } from 'react';
import { api } from '../../api';
import type { Note } from '../../types';
import type { NoteKeeper } from '../r1-review/noteKeeper';
import type { RoundNotes } from '../r1-review/useRoundNotes';

export function useSessionNotes(sessionId: string | null, keeper: NoteKeeper) {
  const [read, setRead] = useState<RoundNotes>({ status: 'loading' });
  const [readKey, setReadKey] = useState(0);
  const saved = useSyncExternalStore(keeper.subscribe, keeper.saved);

  useEffect(() => {
    if (!sessionId) return;
    let live = true;
    setRead({ status: 'loading' });
    Promise.resolve()
      .then(() => api.listSessionNotes(sessionId))
      .then(({ notes }) => {
        if (live) setRead({ status: 'ready', notes });
      })
      .catch(() => {
        if (live) setRead({ status: 'failed' });
      });
    return () => {
      live = false;
    };
  }, [sessionId, readKey]);

  const retry = useCallback(() => {
    setRead({ status: 'loading' });
    setReadKey((key) => key + 1);
  }, []);

  const state = useMemo<RoundNotes>(() => {
    if (read.status !== 'ready') return read;
    const listed = new Set(read.notes.map((note) => note.id));
    const mine = saved.filter((note: Note) => note.session_id === sessionId && !note.round_id && !listed.has(note.id));
    return { status: 'ready', notes: [...read.notes, ...mine] };
  }, [read, saved, sessionId]);

  return { state, retry };
}
