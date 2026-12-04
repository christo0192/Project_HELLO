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
 * - Session, shared viewer (M039, no app role) → the shared candidate page on
 *   `/candidates/<uuid>` and `/interviews/<uuid>` only, rendered here instead of
 *   the children; `/` follows a parked shared link; anything else → /shared-only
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
import { Navigate, Outlet, useLocation } from 'react-router-dom';
import { useAuth, type MembershipRole } from '../lib/auth';
import { consumeReturnTo, sanitizeReturnTo, sharedLinkTarget } from '../lib/return-to';
import { ErrorPanel, LoadingPanel } from './design';

// Lazy: staff never load the shared page's code.
const SharedCandidatePage = lazy(async () => ({
  default: (await import('../pages/SharedCandidatePage')).SharedCandidatePage,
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
  return <Navigate to={sharedLinkTarget(target) ? target! : SHARED_ONLY_PATH} replace />;
}

/**
 * M039: everything a shared viewer can be shown by a protected route. Only the
 * two exact shared links render the shared page, and they render it HERE, in
 * place of `<Outlet/>`, so `Layout` and every staff page are never mounted.
 */
function SharedViewerRoute({ pathname }: { pathname: string }) {
  const target = sharedLinkTarget(sharedLinkPath(pathname));
  if (target) {
    return (
      <Suspense
        fallback={
          <div className="app-ground flex min-h-screen items-center justify-center">
            <LoadingPanel label="Loading…" />
          </div>
        }
      >
        <SharedCandidatePage key={`${target.kind}:${target.id}`} target={target} />
      </Suspense>
    );
  }
  if (pathname === '/') return <SharedLanding />;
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
    // M039: a shared link with one trailing slash is parked without it; every
    // other address is sanitized exactly as it was (the scoped review included).
    const shared = sharedLinkPath(location.pathname);
    const returnTo = sanitizeReturnTo(sharedLinkTarget(shared) ? shared : location.pathname);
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
    return <SharedViewerRoute pathname={location.pathname} />;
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
