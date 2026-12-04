/**
 * M039: the shared candidate page. What a SHARED VIEWER (an Interview Kickstart
 * or Dexity Google Workspace account with no app role) sees at a shared
 * candidate link, `/candidates/<uuid>` or `/interviews/<uuid>`: that one
 * candidate's phone screening scorecard and R1 interview scorecard, and nothing
 * else.
 *
 * Rendered by `ProtectedRoute` itself, never through an `<Outlet/>`, so the app
 * shell (`Layout`, the sidebar, every staff page) is never mounted for a shared
 * viewer. It has no link of any kind: the only way out is Sign out. The address
 * is the one that was shared, unchanged.
 *
 * Its only reads are the two shared routes (through `useSharedView`); the server
 * decides what is in them. Arrival is the consume point for a parked sign-in
 * return-to, as on the scoped Ashby review page.
 *
 * States: loading; not available (404, no Retry); the daily limit of shared
 * candidates (429 `shared_view_daily_limit`, no Retry); access refused (403:
 * switched off or revoked mid-session) goes to the blocked page; anything else
 * (the per-minute limit, a 5xx, the network) is an error with Retry.
 */

import { useEffect } from 'react';
import { Navigate, useNavigate } from 'react-router-dom';
import { CandidateButton, CandidateErrorState, CandidateLoadingState } from '../components/design/candidate';
import { SharedScorecardView } from '../components/shared-view/SharedScorecardView';
import { errorCode, errorStatus, useSharedView } from '../components/shared-view/useSharedView';
import { CandidateShell } from '../components/talent/CandidateShell';
import { apiErrorCopy } from '../lib/api-error-copy';
import { useAuth } from '../lib/auth';
import { clearReturnTo } from '../lib/return-to';
import type { SharedLinkTarget } from '../lib/return-to';

export const SHARED_NOT_AVAILABLE = 'This candidate link is not available.';
export const SHARED_DAILY_LIMIT = 'You have opened many shared candidates today. Try again tomorrow.';

export interface SharedCandidatePageProps {
  target: SharedLinkTarget;
}

export function SharedCandidatePage({ target }: SharedCandidatePageProps) {
  const { user, signOut } = useAuth();
  const navigate = useNavigate();
  const { load, reload } = useSharedView(target);

  // Reaching a shared link is the end of any sign-in round trip, whatever the API then answers.
  useEffect(clearReturnTo, []);

  const signOutAndLeave = async () => {
    await signOut();
    navigate('/login', { replace: true });
  };

  const actions = (
    <div className="flex flex-wrap items-center gap-3 sm:justify-end">
      {user?.email && <span className="text-label text-[var(--c-ink-secondary)]">Signed in as {user.email}</span>}
      <CandidateButton variant="secondary" size="md" onClick={() => void signOutAndLeave()}>
        Sign out
      </CandidateButton>
    </div>
  );

  if (load.status === 'loading') {
    return (
      <CandidateShell as="main" width="narrow" className="app-ground min-h-screen">
        <CandidateLoadingState label="Loading scorecards…" />
      </CandidateShell>
    );
  }

  if (load.status === 'error') {
    const status = errorStatus(load.error);
    // Switched off, or access revoked since sign-in: the blocked page, which offers Sign out.
    if (status === 403) return <Navigate to="/unauthorized" replace />;
    const dailyLimit = status === 429 && errorCode(load.error) === 'shared_view_daily_limit';
    const final = status === 404 || dailyLimit;
    return (
      <CandidateShell as="main" width="narrow" className="app-ground min-h-screen">
        <div className="mb-4 flex justify-end">{actions}</div>
        <CandidateErrorState
          message={status === 404 ? SHARED_NOT_AVAILABLE : dailyLimit ? SHARED_DAILY_LIMIT : apiErrorCopy(load.error)}
          onRetry={final ? undefined : reload}
        />
      </CandidateShell>
    );
  }

  return (
    <CandidateShell as="main" width="wide" className="app-ground min-h-screen">
      <SharedScorecardView view={load.view} actions={actions} />
    </CandidateShell>
  );
}
