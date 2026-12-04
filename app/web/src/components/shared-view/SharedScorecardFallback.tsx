/**
 * M039 D5: the staff pages' not-found fallback, in its smallest form.
 *
 * When the staff API answers "not found / forbidden" on the candidate page or
 * the R1 review (an interviewer who does not own the candidate), the page
 * renders this in place of that state. It tries the shared route ONCE: on a 200
 * it shows the shared scorecard view; on anything else it shows exactly the
 * state the page would have shown (`children`), unchanged.
 *
 * The server decides: the shared route applies the same organisation Google
 * gate, caps and audit as for any shared viewer.
 */

import type { ReactNode } from 'react';
import { CandidateLoadingState } from '../design/candidate';
import type { SharedLinkTarget } from '../../lib/return-to';
import { SharedScorecardView } from './SharedScorecardView';
import { useSharedView } from './useSharedView';

export interface SharedScorecardFallbackProps {
  target: SharedLinkTarget;
  /** Today's not-found / forbidden state, shown whenever the shared route does not answer 200. */
  children: ReactNode;
}

export function SharedScorecardFallback({ target, children }: SharedScorecardFallbackProps) {
  const { load } = useSharedView(target);
  if (load.status === 'loading') return <CandidateLoadingState label="Loading candidate…" />;
  if (load.status === 'ready') return <SharedScorecardView view={load.view} />;
  return <>{children}</>;
}
