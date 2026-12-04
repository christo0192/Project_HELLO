/**
 * M039: one read of the shared candidate scorecard view, for the shared page
 * and the staff pages' not-found fallback (D5).
 *
 * The id comes from the address the person opened, already matched exactly by
 * `sharedLinkTarget` (lib/return-to.ts), and goes only to the two shared routes:
 * a candidate link to GET /api/shared/candidates/:id, an R1 review link to
 * GET /api/shared/interview-rounds/:roundId (which answers the same view for the
 * round's candidate).
 */

import { useCallback, useEffect, useState } from 'react';
import { api } from '../../api';
import type { SharedLinkTarget } from '../../lib/return-to';
import type { SharedCandidateView } from '../../types';

export type SharedViewLoad =
  | { status: 'loading' }
  | { status: 'ready'; view: SharedCandidateView }
  | { status: 'error'; error: unknown };

export function readSharedView(target: SharedLinkTarget): Promise<SharedCandidateView> {
  return target.kind === 'candidate'
    ? api.getSharedCandidate(target.id)
    : api.getSharedInterviewRound(target.id);
}

/** The read, and a way to make it again (a Retry). */
export function useSharedView(target: SharedLinkTarget): { load: SharedViewLoad; reload: () => void } {
  const { kind, id } = target;
  const [load, setLoad] = useState<SharedViewLoad>({ status: 'loading' });
  const [readKey, setReadKey] = useState(0);

  useEffect(() => {
    let live = true;
    setLoad({ status: 'loading' });
    // `Promise.resolve()` first: a throw inside the call is a rejection here, never a crash of the page.
    Promise.resolve()
      .then(() => readSharedView({ kind, id }))
      .then((view) => {
        if (live) setLoad({ status: 'ready', view });
      })
      .catch((error: unknown) => {
        if (live) setLoad({ status: 'error', error });
      });
    return () => {
      live = false;
    };
  }, [kind, id, readKey]);

  const reload = useCallback(() => setReadKey((key) => key + 1), []);
  return { load, reload };
}

export function errorStatus(error: unknown): number {
  const status = (error as { status?: unknown } | null)?.status;
  return typeof status === 'number' ? status : 0;
}

export function errorCode(error: unknown): string | null {
  const code = (error as { code?: unknown } | null)?.code;
  return typeof code === 'string' ? code : null;
}
