/**
 * Route guard that requires an authenticated session and a resolved role.
 *
 * - No session → redirect to /login, carrying an allowlisted return-to in
 *   router state (never a query parameter) so a deep-linked scoped review
 *   survives the sign-in round trip. Any non-allowlisted path is dropped.
 * - Session, role still resolving → loading state (never children)
 * - Session, role resolved null (denied / stale session / API failure)
 *   → redirect to /unauthorized (fail closed)
 * - Session + resolved role → render children
 * - Session, shared viewer (M039, no app role) → the REAL candidate page on
 *   `/candidates/<uuid>` and the REAL R1 review on `/interviews/<uuid>` only,
 *   rendered here in a bare shell (no Layout, no sidebar) instead of the
 *   children; `/` follows a parked shared link; anything else → /shared-only
 *
 * ADR-0011: single factor — no MFA/AAL2 requirement. The API is always
 * authoritative: it enforces an ACTIVE server-held allowlist entry plus the
 * role on every request. This guard is UX only and must never be treated as
 * the security boundary.
 *
 * Renders no recruiter/candidate data before the role resolves, so a user
 * whose allowlist entry was revoked never sees data flash before denial.
 */

import { lazy, Suspense, useMemo } from 'react';
import type { ReactNode } from 'react';
import { Navigate, Outlet, useLocation, useNavigate } from 'react-router-dom';
import { useAuth, type MembershipRole } from '../lib/auth';
import { consumeReturnTo, returnToFor, sharedLinkTarget } from '../lib/return-to';
import { useBucketNotifications } from '../lib/buckets';
import { NotificationBell } from './buckets/NotificationBell';
import type { SharedLinkTarget } from '../lib/return-to';
import { Button, ErrorPanel, LoadingPanel } from './design';
import { ErrorBoundary } from './ErrorBoundary';

// The same lazy chunks App.tsx routes to: a shared viewer gets the real pages.
const CandidateDetailPage = lazy(async () => ({
  default: (await import('../pages/CandidateDetailPage')).CandidateDetailPage,
}));
const R1ReviewPage = lazy(async () => ({
  default: (await import('../pages/R1ReviewPage')).R1ReviewPage,
}));
// Candidate buckets: a shared viewer sees the bucket shared with them and the list of what is.
const BucketPage = lazy(async () => ({
  default: (await import('../pages/BucketPage')).BucketPage,
}));
const BucketsListPage = lazy(async () => ({
  default: (await import('../pages/BucketPage')).BucketsListPage,
}));

/** Where a shared viewer goes on anything that is not a shared candidate link. */
export const SHARED_ONLY_PATH = '/shared-only';

/**
 * M039: the address as a shared link is matched: ONE trailing slash dropped
 * (`/candidates/<uuid>/` is the same link). The patterns themselves stay exact
 * (lib/return-to.ts), so two slashes, an extra segment, a non-UUID or an
 * encoded slash still match nothing. `/` stays `/`.
 */
function sharedLinkPath(pathname: string): string {
  return pathname.length > 1 && pathname.endsWith('/') ? pathname.slice(0, -1) : pathname;
}

/**
 * M039: a shared viewer at `/`, the sign-in fallback landing (`PostAuthLanding`
 * never renders for them). A parked shared link is consumed and followed;
 * anything else is the shared-only page.
 */
function SharedLanding() {
  const target = useMemo(() => consumeReturnTo(), []);
  // A parked link may carry its allowlisted `?tab=` (lib/return-to.ts); the path decides.
  const path = target === null ? null : target.split('?')[0];
  // No parked link and no other word from the server: a shared viewer's home is "Shared with you", which says the
  // shared-only line itself when nothing is shared.
  return <Navigate to={target !== null && sharedLinkTarget(path) ? target : '/buckets'} replace />;
}

/**
 * M039: the bare shell a shared viewer's page sits in: who is signed in and
 * Sign out, nothing else. No Layout, no sidebar, no link of its own.
 */
function SharedViewerShell({ resetKey, children }: { resetKey: string; children: ReactNode }) {
  const { user, signOut } = useAuth();
  const navigate = useNavigate();
  // Candidate buckets: the bell sits left of Sign out, and is not drawn on an API without it.
  const bell = useBucketNotifications(user?.id ?? null);
  const signOutAndLeave = async () => {
    await signOut();
    navigate('/login', { replace: true });
  };
  return (
    <div
      data-shared-viewer-shell=""
      // Drawn at 80% at 1024px and wider, as the staff shell is (index.css `.app-scale-80`).
      className="app-scale-80 app-ground flex min-h-[calc(100vh/var(--app-zoom,1))] flex-col text-ink"
    >
      <header className="flex flex-wrap items-center justify-end gap-3 border-b border-line-strong bg-surface-tertiary px-4 py-2 sm:px-6">
        {user?.email && <span className="min-w-0 truncate text-label text-ink-secondary">Signed in as {user.email}</span>}
        <NotificationBell bell={bell} align="right" />
        <Button variant="secondary" size="sm" onClick={() => void signOutAndLeave()}>
          Sign out
        </Button>
      </header>
      <main id="main-content" tabIndex={-1} className="sheet m-2 min-w-0 flex-1 outline-none">
        <div className="mx-auto max-w-page px-4 py-6 sm:p-6">
          <ErrorBoundary resetKey={resetKey}>
            <Suspense fallback={<LoadingPanel label="Loading…" />}>{children}</Suspense>
          </ErrorBoundary>
        </div>
      </main>
    </div>
  );
}

/** The real page for a shared link. Its route params and query come from the router, as for staff. */
function SharedViewerPage({ target }: { target: SharedLinkTarget }) {
  const key = `${target.kind}:${target.id}`;
  return (
    <SharedViewerShell resetKey={key}>
      {target.kind === 'candidate' ? (
        <CandidateDetailPage key={key} />
      ) : target.kind === 'bucket' ? (
        <BucketPage key={key} />
      ) : (
        <R1ReviewPage key={key} />
      )}
    </SharedViewerShell>
  );
}

/**
 * M039: everything a shared viewer can be shown by a protected route. Only the
 * two exact shared links render a page, and they render it HERE, in place of
 * `<Outlet/>`, so `Layout` and every other staff page are never mounted.
 */
function SharedViewerRoute({ pathname, search }: { pathname: string; search: string }) {
  const target = sharedLinkTarget(sharedLinkPath(pathname));
  // The API matches a shared viewer's ids in lower case only: the same link, its query kept.
  if (target && target.id !== target.id.toLowerCase()) {
    const base = target.kind === 'candidate' ? '/candidates/' : target.kind === 'bucket' ? '/buckets/' : '/interviews/';
    return <Navigate to={`${base}${target.id.toLowerCase()}${search}`} replace />;
  }
  if (target) return <SharedViewerPage target={target} />;
  if (pathname === '/') return <SharedLanding />;
  // The "Shared with you" page: the buckets colleagues shared with this person's email.
  if (sharedLinkPath(pathname) === '/buckets') {
    return (
      <SharedViewerShell resetKey="buckets">
        <BucketsListPage />
      </SharedViewerShell>
    );
  }
  return <Navigate to={SHARED_ONLY_PATH} replace />;
}

interface ProtectedRouteProps {
  /**
   * Optional role gate (UX only — APIs remain authoritative). When set:
   *   - role unresolved / /api/me failed → fail closed (never render content)
   *   - role mismatch → redirect to /unauthorized
   */
  requireRole?: MembershipRole;
}

export function ProtectedRoute({ requireRole }: ProtectedRouteProps = {}) {
  const { isLoading, isAuthenticated, role, principal, isRoleLoading, roleCheckFailed, retryRoleCheck } = useAuth();
  const location = useLocation();

  // Still checking session — no data rendered
  if (isLoading) {
    return (
      <div className="app-ground flex min-h-screen items-center justify-center">
        <LoadingPanel label="Checking session…" />
      </div>
    );
  }

  // No session at all — redirect to login. The return-to is validated against
  // an exact path allowlist BEFORE it is handed to the login page, and travels
  // in router state only, so no attacker-supplied destination can ride along.
  if (!isAuthenticated) {
    // M039: a shared link with one trailing slash is parked without it, keeping
    // only an allowlisted `?tab=`; every other address is sanitized exactly as
    // it was (the scoped review included).
    const returnTo = returnToFor(location.pathname, location.search);
    return (
      <Navigate
        to="/login"
        replace
        state={returnTo ? { returnTo } : undefined}
      />
    );
  }

  // Role still resolving — never render children speculatively. This applies
  // to EVERY protected route, not just role-gated ones, so no recruiter or
  // candidate data can flash before authorization is known.
  if (isRoleLoading) {
    return (
      <div className="app-ground flex min-h-screen items-center justify-center">
        <LoadingPanel label="Checking access…" />
      </div>
    );
  }

  // M039: a shared viewer (no app role) is decided here, before any <Outlet/>
  // or Layout can render, in every ProtectedRoute: the two exact shared links
  // show the shared page in place, `/` follows a parked shared link, and
  // everything else is the shared-only page. Never the staff pages.
  if (principal === 'shared_viewer') {
    return <SharedViewerRoute pathname={location.pathname} search={location.search} />;
  }

  // The check itself failed: a blip, not an answer. Still fail closed, with no
  // data on screen, but in place and with a Retry: a redirect to "Access denied"
  // stuck for someone who was never denied, and reloading did not clear it.
  if (role === null && roleCheckFailed) {
    return (
      <div className="app-ground flex min-h-screen items-center justify-center px-4">
        <ErrorPanel
          className="sheet w-full max-w-md"
          message="We couldn't check your access."
          onRetry={() => void retryRoleCheck()}
        />
      </div>
    );
  }

  // Role resolved to null: /api/me said no (revoked allowlist entry, inactive
  // account, stale session). Fail closed.
  if (role === null) {
    return <Navigate to="/unauthorized" replace />;
  }

  // Phase 9 L4 (invariant 5): role gate. A resolved mismatch redirects
  // unauthorized. The API re-checks the role on every request regardless.
  if (requireRole && role !== requireRole) {
    return <Navigate to="/unauthorized" replace />;
  }

  // Authenticated with a resolved, sufficient role — render children
  return <Outlet />;
}
