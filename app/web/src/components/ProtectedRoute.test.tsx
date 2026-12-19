/**
 * ProtectedRoute tests — ADR-0011 (single factor, allowlist authorization).
 *
 * Verifies:
 *   - Loading state while the session check is in progress
 *   - Redirects to /login when there is no session
 *   - NO MFA redirects: /mfa/enroll and /mfa/challenge are never targeted
 *   - Renders protected content for a valid session with a resolved role
 *   - No recruiter/candidate data flashes before the role resolves
 *   - A resolved null role (revoked entry / stale session / API failure)
 *     fails closed to /unauthorized
 *   - requireRole gate still enforced
 */

import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { MemoryRouter, Outlet, Routes, Route, useLocation } from 'react-router-dom';
import { describe, it, expect, vi } from 'vitest';
import { ProtectedRoute } from './ProtectedRoute';
import { rememberReturnTo, resetReturnToReplay } from '../lib/return-to';

// ── Mock useAuth ───────────────────────────────────────────────────────

function createMockAuth(overrides: Record<string, any> = {}) {
  return {
    isLoading: false,
    isAuthenticated: false,
    needsMfa: false, // ADR-0011: always false
    factors: [] as Array<{ id: string; type: 'totp' }>,
    user: null,
    session: null,
    aal: null as ('aal1' | 'aal2' | null),
    role: null as ('admin' | 'interviewer' | 'viewer' | null),
    isRoleLoading: false,
    signIn: vi.fn(),
    signOut: vi.fn(),
    signInWithSSO: vi.fn(),
    enrollMfa: vi.fn(),
    challengeMfa: vi.fn(),
    refreshSession: vi.fn(),
    ...overrides,
  };
}

let mockAuth: ReturnType<typeof createMockAuth>;

vi.mock('../lib/auth', () => ({
  useAuth: () => mockAuth,
}));

// M039: a shared viewer gets the REAL pages (their own suites test them); here each
// stands in by saying the route param and the `tab` query it was given by the router.
vi.mock('../pages/CandidateDetailPage', async () => {
  const { useParams, useSearchParams } = await import('react-router-dom');
  return {
    CandidateDetailPage: () => {
      const { id } = useParams();
      const [params] = useSearchParams();
      return <div data-testid="shared-page" data-tab={params.get('tab') ?? ''}>{`candidate:${id}`}</div>;
    },
  };
});
// Candidate buckets: the shell's bell asks the API, and the bucket pages have their own suites.
vi.mock('../api', () => ({ api: {} }));
vi.mock('../pages/BucketPage', async () => {
  const { useParams } = await import('react-router-dom');
  return {
    BucketPage: () => <div data-testid="shared-page">{`bucket:${useParams().id}`}</div>,
    BucketsListPage: () => <div data-testid="shared-buckets">Shared with you</div>,
  };
});
vi.mock('../pages/R1ReviewPage', async () => {
  const { useParams, useSearchParams } = await import('react-router-dom');
  return {
    R1ReviewPage: () => {
      const { roundId } = useParams();
      const [params] = useSearchParams();
      return <div data-testid="shared-page" data-tab={params.get('tab') ?? ''}>{`interview_round:${roundId}`}</div>;
    },
  };
});

// ── Test harness ───────────────────────────────────────────────────────

function renderProtectedRoute(initialEntry = '/protected', requireRole?: 'admin') {
  const guard = requireRole ? (
    <ProtectedRoute requireRole={requireRole} />
  ) : (
    <ProtectedRoute />
  );
  return render(
    <MemoryRouter initialEntries={[initialEntry]}>
      <Routes>
        <Route element={guard}>
          <Route path="/protected" element={<div data-testid="protected-content">Dashboard</div>} />
          <Route path="/admin" element={<div data-testid="admin-content">Admin</div>} />
        </Route>
        <Route path="/login" element={<div data-testid="login-page">Login</div>} />
        <Route path="/unauthorized" element={<div data-testid="unauthorized-page">Unauthorized</div>} />
        <Route path="/mfa/enroll" element={<div data-testid="mfa-enroll">MFA Enroll</div>} />
        <Route path="/mfa/challenge" element={<div data-testid="mfa-challenge">MFA Challenge</div>} />
      </Routes>
    </MemoryRouter>,
  );
}

/** A valid single-factor session with a resolved role. */
function authedWithRole(role: 'admin' | 'interviewer' | 'viewer') {
  mockAuth.isLoading = false;
  mockAuth.isAuthenticated = true;
  mockAuth.aal = 'aal1'; // single factor — must be sufficient
  mockAuth.session = { access_token: 'tok' } as any;
  mockAuth.isRoleLoading = false;
  mockAuth.role = role;
}

describe('ProtectedRoute', () => {
  beforeEach(() => {
    mockAuth = createMockAuth();
  });

  it('shows loading state while auth is being checked', () => {
    mockAuth.isLoading = true;
    renderProtectedRoute();

    expect(screen.getByText('Checking session…')).toBeInTheDocument();
    expect(screen.queryByTestId('protected-content')).not.toBeInTheDocument();
  });

  it('redirects to /login when no session', async () => {
    mockAuth.isLoading = false;
    mockAuth.isAuthenticated = false;

    renderProtectedRoute();

    await waitFor(() => {
      expect(screen.getByTestId('login-page')).toBeInTheDocument();
    });
  });

  it('renders protected content for a single-factor (aal1) session with a resolved role', () => {
    authedWithRole('viewer');

    renderProtectedRoute();

    expect(screen.getByTestId('protected-content')).toBeInTheDocument();
    expect(screen.queryByTestId('login-page')).not.toBeInTheDocument();
  });

  // ── ADR-0011: MFA routes are never targeted ──────────────────────
  describe('ADR-0011: no MFA redirects', () => {
    it('never redirects to /mfa/enroll for an aal1 session with no factors', async () => {
      authedWithRole('admin');
      mockAuth.factors = [];

      renderProtectedRoute();

      await waitFor(() => {
        expect(screen.getByTestId('protected-content')).toBeInTheDocument();
      });
      expect(screen.queryByTestId('mfa-enroll')).not.toBeInTheDocument();
      expect(screen.queryByTestId('mfa-challenge')).not.toBeInTheDocument();
    });

    it('never redirects to /mfa/challenge even when verified factors exist', async () => {
      authedWithRole('admin');
      mockAuth.factors = [{ id: 'f1', type: 'totp' }];

      renderProtectedRoute();

      await waitFor(() => {
        expect(screen.getByTestId('protected-content')).toBeInTheDocument();
      });
      expect(screen.queryByTestId('mfa-challenge')).not.toBeInTheDocument();
      expect(screen.queryByTestId('mfa-enroll')).not.toBeInTheDocument();
    });
  });

  // ── No data flash before role resolution ─────────────────────────
  describe('no data flashes before role resolution', () => {
    it('renders no content while the role is still resolving (ungated route)', () => {
      mockAuth.isLoading = false;
      mockAuth.isAuthenticated = true;
      mockAuth.session = { access_token: 'tok' } as any;
      mockAuth.isRoleLoading = true;
      mockAuth.role = null;

      renderProtectedRoute();

      expect(screen.getByText('Checking access…')).toBeInTheDocument();
      expect(screen.queryByTestId('protected-content')).not.toBeInTheDocument();
      expect(screen.queryByTestId('unauthorized-page')).not.toBeInTheDocument();
    });

    it('renders no content while the role is still resolving (role-gated route)', () => {
      mockAuth.isLoading = false;
      mockAuth.isAuthenticated = true;
      mockAuth.session = { access_token: 'tok' } as any;
      mockAuth.isRoleLoading = true;
      mockAuth.role = null;

      renderProtectedRoute('/admin', 'admin');

      expect(screen.getByText('Checking access…')).toBeInTheDocument();
      expect(screen.queryByTestId('admin-content')).not.toBeInTheDocument();
      expect(screen.queryByTestId('unauthorized-page')).not.toBeInTheDocument();
    });
  });

  // ── Stale session / revoked allowlist entry fails closed ─────────
  describe('a check that failed is not a denial', () => {
    it('stays in place with a Retry, renders no data, and never says denied', async () => {
      mockAuth.isLoading = false;
      mockAuth.isAuthenticated = true;
      mockAuth.session = { access_token: 'tok' } as any;
      mockAuth.isRoleLoading = false;
      mockAuth.role = null;
      (mockAuth as any).roleCheckFailed = true;
      const retry = vi.fn().mockResolvedValue(undefined);
      (mockAuth as any).retryRoleCheck = retry;

      renderProtectedRoute();

      expect(await screen.findByRole('alert')).toHaveTextContent("We couldn't check your access.");
      expect(screen.queryByTestId('protected-content')).not.toBeInTheDocument();
      expect(screen.queryByTestId('unauthorized-page')).not.toBeInTheDocument();
      fireEvent.click(screen.getByRole('button', { name: 'Try again' }));
      expect(retry).toHaveBeenCalledTimes(1);
      (mockAuth as any).roleCheckFailed = false;
    });
  });

  describe('stale session fails closed', () => {
    it('redirects to /unauthorized when the role resolved to null (revoked/denied)', async () => {
      mockAuth.isLoading = false;
      mockAuth.isAuthenticated = true;
      mockAuth.session = { access_token: 'tok' } as any;
      mockAuth.isRoleLoading = false;
      mockAuth.role = null; // /api/me denied — allowlist entry revoked

      renderProtectedRoute();

      await waitFor(() => {
        expect(screen.getByTestId('unauthorized-page')).toBeInTheDocument();
      });
      expect(screen.queryByTestId('protected-content')).not.toBeInTheDocument();
    });

    it('never renders admin content for a stale session on a gated route', async () => {
      mockAuth.isLoading = false;
      mockAuth.isAuthenticated = true;
      mockAuth.session = { access_token: 'tok' } as any;
      mockAuth.isRoleLoading = false;
      mockAuth.role = null;

      renderProtectedRoute('/admin', 'admin');

      await waitFor(() => {
        expect(screen.getByTestId('unauthorized-page')).toBeInTheDocument();
      });
      expect(screen.queryByTestId('admin-content')).not.toBeInTheDocument();
    });
  });

  it('has loading axe accessibility', async () => {
    mockAuth.isLoading = true;
    const { container } = renderProtectedRoute();

    await expect(container).toHaveNoViolations();
  });

  // ── Phase 9 L4: role gate (UX only; APIs authoritative) ───────────
  describe('requireRole gate (Phase 9)', () => {
    it('renders admin content for an admin with resolved role', () => {
      authedWithRole('admin');
      renderProtectedRoute('/admin', 'admin');
      expect(screen.getByTestId('admin-content')).toBeInTheDocument();
    });

    it('redirects non-admin to /unauthorized', async () => {
      authedWithRole('interviewer');
      renderProtectedRoute('/admin', 'admin');
      await waitFor(() => {
        expect(screen.getByTestId('unauthorized-page')).toBeInTheDocument();
      });
      expect(screen.queryByTestId('admin-content')).not.toBeInTheDocument();
    });

    it('redirects a viewer to /unauthorized on an admin route', async () => {
      authedWithRole('viewer');
      renderProtectedRoute('/admin', 'admin');
      await waitFor(() => {
        expect(screen.getByTestId('unauthorized-page')).toBeInTheDocument();
      });
    });
  });
});

/**
 * M039: a shared viewer is decided by ProtectedRoute BEFORE any <Outlet/> or
 * Layout renders, in every instance (plain, admin-gated): only the two exact
 * shared links render the shared page, `/` follows a parked shared link, and
 * everything else is /shared-only.
 */
describe('ProtectedRoute: the shared viewer (M039)', () => {
  const UUID = '11111111-1111-4111-8111-111111111111';
  const STAFF_PATHS = ['/dashboard', '/impact', '/candidates', '/interviews', '/roles', '/phone-calendar'];

  /** The app's shape: the guard, then the shell (with the sidebar's links), then the pages. */
  function FakeLayout() {
    return (
      <div data-testid="layout">
        <nav aria-label="Main navigation">
          {STAFF_PATHS.map((path) => (
            <a key={path} href={path}>
              {path}
            </a>
          ))}
        </nav>
        <Outlet />
      </div>
    );
  }

  function LoginProbe() {
    const location = useLocation();
    const returnTo = (location.state as { returnTo?: string } | null)?.returnTo;
    return <div data-testid="login-page">{returnTo ?? 'none'}</div>;
  }

  function renderApp(initialEntry: string) {
    const page = (name: string) => <div data-testid="staff-page">{name}</div>;
    return render(
      <MemoryRouter initialEntries={[initialEntry]}>
        <Routes>
          <Route element={<ProtectedRoute />}>
            <Route element={<FakeLayout />}>
              <Route index element={page('landing')} />
              <Route path="/dashboard" element={page('dashboard')} />
              <Route path="/impact" element={page('impact')} />
              <Route path="/candidates" element={page('candidates')} />
              <Route path="/candidates/:id" element={page('candidate')} />
              <Route path="/buckets" element={page('buckets')} />
              <Route path="/buckets/:id" element={page('bucket')} />
              <Route path="/interviews" element={page('interviews')} />
              <Route path="/interviews/meet-bookings" element={page('meet-bookings')} />
              <Route path="/interviews/:roundId" element={page('review')} />
              {/* Any other address meets the guard too: what it decides for a path no page has. */}
              <Route path="*" element={page('other')} />
            </Route>
          </Route>
          <Route element={<ProtectedRoute />}>
            <Route path="/ashby/review/:applicationLinkId" element={page('ashby-review')} />
          </Route>
          <Route element={<ProtectedRoute requireRole="admin" />}>
            <Route element={<FakeLayout />}>
              <Route path="/mission-control" element={page('mission-control')} />
              <Route path="/admin/shared-probe/:id" element={page('admin-probe')} />
            </Route>
          </Route>
          <Route path="/shared-only" element={<div data-testid="shared-only">Shared links only</div>} />
          <Route path="/login" element={<LoginProbe />} />
          <Route path="/unauthorized" element={<div data-testid="unauthorized-page">Unauthorized</div>} />
        </Routes>
      </MemoryRouter>,
    );
  }

  function sharedViewer() {
    mockAuth.isLoading = false;
    mockAuth.isAuthenticated = true;
    mockAuth.session = { access_token: 'tok' } as any;
    (mockAuth as any).user = { id: 'user-1', email: 'person@interviewkickstart.com' };
    mockAuth.isRoleLoading = false;
    mockAuth.role = null;
    (mockAuth as any).principal = 'shared_viewer';
    (mockAuth as any).roleCheckFailed = false;
  }

  function expectNoShell() {
    expect(screen.queryByTestId('layout')).not.toBeInTheDocument();
    expect(screen.queryByTestId('staff-page')).not.toBeInTheDocument();
    expect(screen.queryByRole('navigation')).not.toBeInTheDocument();
    for (const path of STAFF_PATHS) {
      expect(document.querySelector(`a[href="${path}"]`)).toBeNull();
    }
  }

  beforeEach(() => {
    mockAuth = createMockAuth();
    resetReturnToReplay();
    window.sessionStorage.clear();
  });

  it('renders the real candidate page at /candidates/<uuid>, in the bare shell, never Layout or the staff route', async () => {
    sharedViewer();
    renderApp(`/candidates/${UUID}`);
    expect(await screen.findByTestId('shared-page')).toHaveTextContent(`candidate:${UUID}`);
    expectNoShell();
    // The bare shell: who is signed in, and Sign out. Nothing else, no link.
    const shell = document.querySelector('[data-shared-viewer-shell]');
    expect(shell).not.toBeNull();
    expect(screen.getByText('Signed in as person@interviewkickstart.com')).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Sign out' })).toBeInTheDocument();
    expect(shell!.querySelectorAll('a')).toHaveLength(0);
  });

  it('renders the real R1 review at /interviews/<uuid>, for the round', async () => {
    sharedViewer();
    renderApp(`/interviews/${UUID}`);
    expect(await screen.findByTestId('shared-page')).toHaveTextContent(`interview_round:${UUID}`);
    expectNoShell();
  });

  it.each([
    [`/candidates/${UUID}?tab=phone`, 'phone'],
    [`/interviews/${UUID}?tab=recording`, 'recording'],
  ])('hands the page its query at %s', async (path, tab) => {
    sharedViewer();
    renderApp(path);
    expect(await screen.findByTestId('shared-page')).toHaveAttribute('data-tab', tab);
  });

  it('sends an upper-case link to the same link in lower case, its tab kept (the API matches ids in lower case)', async () => {
    sharedViewer();
    const UPPER = 'ABCDEF12-1111-4111-8111-111111111111';
    renderApp(`/candidates/${UPPER}?tab=phone`);
    const page = await screen.findByTestId('shared-page');
    expect(page).toHaveTextContent(`candidate:${UPPER.toLowerCase()}`);
    expect(page).toHaveAttribute('data-tab', 'phone');
  });

  it('Sign out signs out and goes to /login', async () => {
    sharedViewer();
    renderApp(`/candidates/${UUID}`);
    fireEvent.click(await screen.findByRole('button', { name: 'Sign out' }));
    expect(mockAuth.signOut).toHaveBeenCalledTimes(1);
    expect(await screen.findByTestId('login-page')).toBeInTheDocument();
  });

  it('decides in an admin-gated instance too: /shared-only, never /unauthorized', async () => {
    sharedViewer();
    renderApp('/mission-control');
    expect(await screen.findByTestId('shared-only')).toBeInTheDocument();
    expect(screen.queryByTestId('unauthorized-page')).not.toBeInTheDocument();
    expectNoShell();
  });

  it('decides in an admin-gated instance before its role gate: a shared link under it is the shared page', async () => {
    sharedViewer();
    render(
      <MemoryRouter initialEntries={[`/candidates/${UUID}`]}>
        <Routes>
          <Route element={<ProtectedRoute requireRole="admin" />}>
            <Route element={<FakeLayout />}>
              <Route path="/candidates/:id" element={<div data-testid="staff-page">candidate</div>} />
            </Route>
          </Route>
          <Route path="/unauthorized" element={<div data-testid="unauthorized-page">Unauthorized</div>} />
        </Routes>
      </MemoryRouter>,
    );
    expect(await screen.findByTestId('shared-page')).toHaveTextContent(`candidate:${UUID}`);
    expect(screen.queryByTestId('unauthorized-page')).not.toBeInTheDocument();
    expectNoShell();
  });

  it.each([
    '/dashboard',
    '/impact',
    '/candidates',
    '/interviews',
    '/interviews/meet-bookings',
    `/ashby/review/${UUID}`,
    '/mission-control',
    `/admin/shared-probe/${UUID}`,
    '/candidates/not-a-uuid',
    `/candidates/${UUID}x`,
  ])('sends a shared viewer at %s to /shared-only, with no shell', async (path) => {
    sharedViewer();
    renderApp(path);
    expect(await screen.findByTestId('shared-only')).toBeInTheDocument();
    expectNoShell();
    expect(screen.queryByTestId('shared-page')).not.toBeInTheDocument();
  });

  it('follows a parked shared candidate link from / (the sign-in fallback landing)', async () => {
    sharedViewer();
    rememberReturnTo(`/candidates/${UUID}`);
    renderApp('/');
    expect(await screen.findByTestId('shared-page')).toHaveTextContent(`candidate:${UUID}`);
    expectNoShell();
    expect(window.sessionStorage.getItem('ashby.returnTo')).toBeNull();
  });

  it('follows a parked R1 review link from /', async () => {
    sharedViewer();
    rememberReturnTo(`/interviews/${UUID}`);
    renderApp('/');
    expect(await screen.findByTestId('shared-page')).toHaveTextContent(`interview_round:${UUID}`);
  });

  it('sends / with no parked link, or a parked scoped review, to /buckets: "Shared with you", in the bare shell', async () => {
    sharedViewer();
    renderApp('/');
    expect(await screen.findByTestId('shared-buckets')).toBeInTheDocument();
    expect(document.querySelector('[data-shared-viewer-shell]')).not.toBeNull();
    cleanup();
    resetReturnToReplay();
    rememberReturnTo(`/ashby/review/${UUID}`);
    renderApp('/');
    expect(await screen.findByTestId('shared-buckets')).toBeInTheDocument();
    expect(screen.queryByTestId('layout')).not.toBeInTheDocument();
  });

  it('follows a parked shared bucket link from /, and opens /buckets/<uuid> directly', async () => {
    sharedViewer();
    rememberReturnTo(`/buckets/${UUID}`);
    renderApp('/');
    expect(await screen.findByTestId('shared-page')).toHaveTextContent(`bucket:${UUID}`);
    cleanup();
    resetReturnToReplay();
    renderApp(`/buckets/${UUID}`);
    expect(await screen.findByTestId('shared-page')).toHaveTextContent(`bucket:${UUID}`);
    expectNoShell();
  });

  it('sends an upper-case bucket link to the same link in lower case, and refuses /buckets/<not a uuid>', async () => {
    sharedViewer();
    renderApp(`/buckets/${UUID.toUpperCase()}`);
    expect(await screen.findByTestId('shared-page')).toHaveTextContent(`bucket:${UUID}`);
    cleanup();
    renderApp('/buckets/not-a-uuid');
    expect(await screen.findByTestId('shared-only')).toBeInTheDocument();
  });

  it('shows nothing while the access check is still out, even for a shared link', () => {
    sharedViewer();
    mockAuth.isRoleLoading = true;
    (mockAuth as any).principal = null;
    renderApp(`/candidates/${UUID}`);
    expect(screen.getByText('Checking access…')).toBeInTheDocument();
    expect(screen.queryByTestId('shared-page')).not.toBeInTheDocument();
    expectNoShell();
  });

  it('a check that failed is the Retry, not the shared page', async () => {
    sharedViewer();
    (mockAuth as any).principal = null;
    (mockAuth as any).roleCheckFailed = true;
    (mockAuth as any).retryRoleCheck = vi.fn();
    renderApp(`/candidates/${UUID}`);
    expect(await screen.findByRole('alert')).toHaveTextContent("We couldn't check your access.");
    expect(screen.queryByTestId('shared-page')).not.toBeInTheDocument();
  });

  it.each([`/candidates/${UUID}`, `/interviews/${UUID}`])(
    'sends a signed-out visitor at %s to /login, carrying the link',
    async (path) => {
      renderApp(path);
      expect(await screen.findByTestId('login-page')).toHaveTextContent(path);
    },
  );

  it.each([
    [`/candidates/${UUID}?tab=phone`, `/candidates/${UUID}?tab=phone`],
    [`/candidates/${UUID}/?tab=phone`, `/candidates/${UUID}?tab=phone`],
    [`/candidates/${UUID}?tab=phone&next=//evil.example`, `/candidates/${UUID}?tab=phone`],
    [`/candidates/${UUID}?tab=bogus`, `/candidates/${UUID}`],
    [`/interviews/${UUID}?tab=recording&attempt=2`, `/interviews/${UUID}?tab=recording`],
  ])('a signed-out visitor at %s goes to /login carrying %s (the tab survives, nothing else)', async (path, carried) => {
    renderApp(path);
    expect((await screen.findByTestId('login-page')).textContent).toBe(carried);
  });

  it('follows a parked shared link WITH its tab from / to the real page on that tab', async () => {
    sharedViewer();
    rememberReturnTo(`/candidates/${UUID}?tab=phone`);
    renderApp('/');
    const page = await screen.findByTestId('shared-page');
    expect(page).toHaveTextContent(`candidate:${UUID}`);
    expect(page).toHaveAttribute('data-tab', 'phone');
    expectNoShell();
  });

  it.each(['/dashboard', `/candidates/${UUID}`])(
    'a staff user whose check failed (the shared route said 503) stays at %s in the Retry state, never /shared-only',
    async (path) => {
      authedWithRole('admin');
      mockAuth.role = null;
      (mockAuth as any).principal = null;
      (mockAuth as any).roleCheckFailed = true;
      (mockAuth as any).retryRoleCheck = vi.fn();
      renderApp(path);
      expect(await screen.findByRole('alert')).toHaveTextContent("We couldn't check your access.");
      expect(screen.queryByTestId('shared-only')).not.toBeInTheDocument();
      expect(screen.queryByTestId('unauthorized-page')).not.toBeInTheDocument();
      expect(screen.queryByTestId('shared-page')).not.toBeInTheDocument();
      expectNoShell();
    },
  );

  describe('one trailing slash is the same shared link', () => {
    it.each([
      [`/candidates/${UUID}/`, `candidate:${UUID}`],
      [`/interviews/${UUID}/`, `interview_round:${UUID}`],
    ])('a shared viewer at %s gets the shared page', async (path, shown) => {
      sharedViewer();
      renderApp(path);
      expect(await screen.findByTestId('shared-page')).toHaveTextContent(shown);
      expectNoShell();
    });

    it.each([`/candidates/${UUID}`, `/interviews/${UUID}`])(
      'a signed-out visitor at %s/ goes to /login carrying the link without the slash',
      async (link) => {
        renderApp(`${link}/`);
        const login = await screen.findByTestId('login-page');
        expect(login.textContent).toBe(link);
      },
    );

    it.each([
      `/candidates/${UUID}//`,
      `/interviews/${UUID}//`,
      `/candidates/${UUID}/extra`,
      `/candidates/${UUID}/extra/`,
      `/interviews/${UUID}/x/`,
      '/candidates/not-a-uuid/',
      `/candidates/${UUID}x/`,
      `/candidates%2F${UUID}/`,
      `/candidates/${UUID.replace(/-/g, '%2F')}/`,
      '/candidates/',
      '/interviews/meet-bookings/',
    ])('a shared viewer at %s still goes to /shared-only', async (path) => {
      sharedViewer();
      renderApp(path);
      expect(await screen.findByTestId('shared-only')).toBeInTheDocument();
      expect(screen.queryByTestId('shared-page')).not.toBeInTheDocument();
      expectNoShell();
    });

    it.each([
      `/candidates/${UUID}//`,
      `/candidates/${UUID}/extra/`,
      '/candidates/not-a-uuid/',
      `/candidates%2F${UUID}/`,
      `/ashby/review/${UUID}/`,
    ])('a signed-out visitor at %s is sent to /login with nothing parked', async (path) => {
      renderApp(path);
      expect(await screen.findByTestId('login-page')).toHaveTextContent('none');
    });

    it.each([
      [`/candidates/${UUID}/`, 'candidate'],
      [`/interviews/${UUID}/`, 'review'],
    ])('leaves staff exactly as before at %s: the shell and the staff page', async (path, name) => {
      authedWithRole('viewer');
      (mockAuth as any).principal = 'staff';
      renderApp(path);
      expect(await screen.findByTestId('staff-page')).toHaveTextContent(name);
      expect(screen.getByTestId('layout')).toBeInTheDocument();
      expect(screen.queryByTestId('shared-page')).not.toBeInTheDocument();
    });
  });

  it('a signed-in account with no access (neither staff nor shared) is still /unauthorized', async () => {
    sharedViewer();
    (mockAuth as any).principal = null;
    renderApp(`/candidates/${UUID}`);
    expect(await screen.findByTestId('unauthorized-page')).toBeInTheDocument();
    expect(screen.queryByTestId('shared-page')).not.toBeInTheDocument();
  });

  it.each([
    [`/candidates/${UUID}`, 'candidate'],
    [`/interviews/${UUID}`, 'review'],
    ['/dashboard', 'dashboard'],
  ])('leaves staff exactly as before at %s: the shell and the staff page', async (path, name) => {
    authedWithRole('viewer');
    (mockAuth as any).principal = 'staff';
    renderApp(path);
    expect(await screen.findByTestId('staff-page')).toHaveTextContent(name);
    expect(screen.getByTestId('layout')).toBeInTheDocument();
    expect(screen.queryByTestId('shared-page')).not.toBeInTheDocument();
  });
});
