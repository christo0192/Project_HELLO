/**
 * Unit tests for the AuthProvider and useAuth hook.
 *
 * These tests mock the Supabase client entirely.  No real network calls.
 * Focus on the state machine: loading → signed out / signed in → AAL check.
 */

import { act, cleanup, render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import {
  AuthProvider,
  useAuth,
  useIsSharedViewer,
  useAuthMe,
  useAuthRole,
  getSsoProviders,
  isCompanyEmail,
  ALLOWED_EMAIL_DOMAINS,
  COMPANY_EMAIL_DOMAINS_LABEL,
  SHARE_QUESTION_MS,
} from '../auth';

// ── Fixtures ──────────────────────────────────────────────────────────

const mockSession = {
  access_token: 'mock-access-token',
  refresh_token: 'mock-refresh-token',
  expires_in: 3600,
  expires_at: Math.floor(Date.now() / 1000) + 3600,
  token_type: 'bearer',
  user: {
    id: 'user-1',
    email: 'recruiter@example.com',
    aud: 'authenticated',
    role: 'authenticated',
    created_at: '2026-01-01T00:00:00Z',
    updated_at: '2026-01-01T00:00:00Z',
    app_metadata: {},
    user_metadata: {},
    identities: [],
    factors: [],
  },
};

const mockAal1Result = {
  data: { currentLevel: 'aal1', nextLevel: 'aal2', currentAuthenticationMethods: ['password'] },
  error: null,
};

const mockAal2Result = {
  data: { currentLevel: 'aal2', nextLevel: 'aal2', currentAuthenticationMethods: ['password', 'totp'] },
  error: null,
};

const mockFactorsNone = {
  data: { all: [], totp: [], phone: [] },
  error: null,
};

const mockFactorVerified = {
  id: 'factor-1',
  type: 'totp',
  factor_type: 'totp',
  status: 'verified',
  created_at: '2026-01-01T00:00:00Z',
  updated_at: '2026-01-01T00:00:00Z',
  friendly_name: 'Auth App',
};

// ── Mock Supabase ─────────────────────────────────────────────────────

let mockSupabase: any;

vi.mock('../supabase', () => ({
  supabase: new Proxy(
    {},
    {
      get(_target, prop) {
        if (prop === 'auth') return mockSupabase?.auth;
        return undefined;
      },
    },
  ),
}));

// Phase 9 L4: AuthProvider loads the authoritative role from /api/me after
// an AAL2 session. The api module must be mocked so no real fetch happens.
// Path is relative to this test file (src/lib/__tests__) → src/api.ts.
const { getMe } = vi.hoisted(() => ({ getMe: vi.fn() }));
vi.mock('../../api', () => ({
  api: { getMe },
  ApiError: class ApiError extends Error {
    status: number;
    constructor(message: string, status: number) {
      super(message);
      this.status = status;
    }
  },
}));

function setupMockSupabase() {
  mockSupabase = {
    auth: {
      getSession: vi.fn().mockResolvedValue({ data: { session: null }, error: null }),
      onAuthStateChange: vi.fn().mockReturnValue({
        data: { subscription: { unsubscribe: vi.fn() } },
      }),
      signInWithPassword: vi.fn(),
      signOut: vi.fn().mockResolvedValue({ error: null }),
      signInWithOAuth: vi.fn(),
      mfa: {
        getAuthenticatorAssuranceLevel: vi.fn().mockResolvedValue(mockAal1Result),
        listFactors: vi.fn().mockResolvedValue(mockFactorsNone),
        enroll: vi.fn(),
        challengeAndVerify: vi.fn(),
      },
    },
  };
}

// ── Test consumer component ────────────────────────────────────────────

function TestConsumer() {
  const {
    user,
    session,
    aal,
    isLoading,
    isAuthenticated,
    needsMfa,
    role,
    signIn,
    signOut,
    enrollMfa,
    challengeMfa,
    signInWithSSO,
  } = useAuth();

  if (isLoading) return <div data-testid="loading">Loading…</div>;

  return (
    <div>
      <div data-testid="session">{session ? 'present' : 'absent'}</div>
      <div data-testid="user-email">{user?.email ?? 'none'}</div>
      <div data-testid="aal">{aal ?? 'null'}</div>
      <div data-testid="authenticated">{isAuthenticated ? 'yes' : 'no'}</div>
      <div data-testid="needs-mfa">{needsMfa ? 'yes' : 'no'}</div>
      <div data-testid="role">{role ?? 'null'}</div>

      <button
        data-testid="sign-in-btn"
        onClick={() => signIn('test@test.com', 'password')}
      >
        Sign In
      </button>
      <button data-testid="sign-out-btn" onClick={signOut}>
        Sign Out
      </button>
      <button
        data-testid="enroll-btn"
        onClick={() => enrollMfa()}
      >
        Enroll
      </button>
      <button
        data-testid="challenge-btn"
        onClick={() => challengeMfa('123456')}
      >
        Challenge
      </button>
      <button
        data-testid="sso-btn"
        onClick={() => signInWithSSO('google')}
      >
        SSO
      </button>
      <button
        data-testid="sso-return-btn"
        onClick={() => signInWithSSO('google', '/ashby/review/11111111-1111-4111-8111-111111111111')}
      >
        SSO with return-to
      </button>
      <button
        data-testid="sso-hostile-btn"
        onClick={() => signInWithSSO('google', 'https://evil.example/ashby/review/11111111-1111-4111-8111-111111111111')}
      >
        SSO with hostile return-to
      </button>
    </div>
  );
}

function renderWithProvider() {
  return render(
    <AuthProvider>
      <TestConsumer />
    </AuthProvider>,
  );
}

describe('AuthProvider', () => {
  beforeEach(() => {
    setupMockSupabase();
    vi.clearAllMocks();
    getMe.mockResolvedValue({ userId: 'user-1', email: 'recruiter@example.com', role: 'admin', active: true });
  });

  it('shows loading state initially, then transitions to no session', async () => {
    renderWithProvider();
    expect(screen.getByTestId('loading')).toBeInTheDocument();
    await waitFor(() => {
      expect(screen.getByTestId('session')).toHaveTextContent('absent');
    });
  });

  it('restores session on mount and authenticates a single-factor (aal1) session', async () => {
    mockSupabase.auth.getSession = vi
      .fn()
      .mockResolvedValue({ data: { session: mockSession }, error: null });
    mockSupabase.auth.mfa.getAuthenticatorAssuranceLevel = vi
      .fn()
      .mockResolvedValue(mockAal1Result);

    renderWithProvider();
    await waitFor(() => {
      expect(screen.getByTestId('user-email')).toHaveTextContent(
        'recruiter@example.com',
      );
      // AAL is still tracked for observability…
      expect(screen.getByTestId('aal')).toHaveTextContent('aal1');
      // …but ADR-0011 removed MFA entirely: needsMfa is always false and a
      // valid single-factor session is authenticated.
      expect(screen.getByTestId('needs-mfa')).toHaveTextContent('no');
      expect(screen.getByTestId('authenticated')).toHaveTextContent('yes');
    });
  });

  it('detects AAL2 session', async () => {
    mockSupabase.auth.getSession = vi
      .fn()
      .mockResolvedValue({ data: { session: mockSession }, error: null });
    mockSupabase.auth.mfa.getAuthenticatorAssuranceLevel = vi
      .fn()
      .mockResolvedValue(mockAal2Result);
    mockSupabase.auth.mfa.listFactors = vi.fn().mockResolvedValue({
      data: { all: [mockFactorVerified], totp: [mockFactorVerified], phone: [] },
      error: null,
    });

    renderWithProvider();
    await waitFor(() => {
      expect(screen.getByTestId('aal')).toHaveTextContent('aal2');
      expect(screen.getByTestId('authenticated')).toHaveTextContent('yes');
      expect(screen.getByTestId('needs-mfa')).toHaveTextContent('no');
    });
    // Authoritative role comes from /api/me, not app_metadata.
    await waitFor(() => expect(screen.getByTestId('role')).toHaveTextContent('admin'));
    expect(getMe).toHaveBeenCalled();
  });

  it.each([
    [500, true],
    [503, true],
    [undefined, true],
    [401, false],
    [403, false],
  ])('a /api/me answer of %s sets roleCheckFailed to %s, and fails closed either way', async (status, failed) => {
    mockSupabase.auth.getSession = vi.fn().mockResolvedValue({ data: { session: mockSession }, error: null });
    getMe.mockRejectedValue(Object.assign(new Error('nope'), { status }));
    function Probe() {
      const { roleCheckFailed, role, isLoading } = useAuth();
      return <div data-testid="check">{isLoading ? 'loading' : `${role ?? 'null'}:${roleCheckFailed}`}</div>;
    }
    render(
      <AuthProvider>
        <Probe />
      </AuthProvider>,
    );
    await waitFor(() => expect(screen.getByTestId('check')).toHaveTextContent(`null:${failed}`));
  });

  describe('the access check at sign-in and on Retry', () => {
    /** The same read of the flags ProtectedRoute makes, and the Retry it offers. */
    function Probe() {
      const { roleCheckFailed, role, isLoading, isRoleLoading, retryRoleCheck } = useAuth();
      return (
        <>
          <div data-testid="check">
            {isLoading || isRoleLoading ? 'loading' : `${role ?? 'null'}:${roleCheckFailed}`}
          </div>
          <button onClick={() => void retryRoleCheck()}>Retry</button>
        </>
      );
    }

    /** Boots signed out and hands back the provider's auth-state handler. */
    async function bootSignedOut() {
      let handler: ((event: string, session: unknown) => void) | null = null;
      mockSupabase.auth.onAuthStateChange = vi.fn((cb: (event: string, session: unknown) => void) => {
        handler = cb;
        return { data: { subscription: { unsubscribe: vi.fn() } } };
      });
      render(
        <AuthProvider>
          <Probe />
        </AuthProvider>,
      );
      await waitFor(() => expect(screen.getByTestId('check')).toHaveTextContent('null:false'));
      return (event: string) => act(async () => handler!(event, mockSession));
    }

    /** Boots on a session whose access check fails, which is what a Retry is for. */
    async function bootOnAFailedCheck() {
      mockSupabase.auth.getSession = vi.fn().mockResolvedValue({ data: { session: mockSession }, error: null });
      getMe.mockRejectedValueOnce(Object.assign(new Error('down'), { status: 503 }));
      render(
        <AuthProvider>
          <Probe />
        </AuthProvider>,
      );
      await waitFor(() => expect(screen.getByTestId('check')).toHaveTextContent('null:true'));
    }

    it.each([
      [500, true],
      [503, true],
      [undefined, true],
      [401, false],
      [403, false],
    ])('a sign-in that meets a %s sets roleCheckFailed to %s', async (status, failed) => {
      const announce = await bootSignedOut();
      getMe.mockRejectedValue(Object.assign(new Error('nope'), { status }));
      await announce('SIGNED_IN');
      await waitFor(() => expect(screen.getByTestId('check')).toHaveTextContent(`null:${failed}`));
    });

    it('a Retry that gets through clears the flag', async () => {
      await bootOnAFailedCheck();
      await userEvent.click(screen.getByRole('button', { name: 'Retry' }));
      await waitFor(() => expect(screen.getByTestId('check')).toHaveTextContent('admin:false'));
    });

    it('a Retry that fails again keeps the flag, so the page keeps its Retry', async () => {
      await bootOnAFailedCheck();
      getMe.mockRejectedValueOnce(Object.assign(new Error('down'), { status: 503 }));
      await userEvent.click(screen.getByRole('button', { name: 'Retry' }));
      await waitFor(() => expect(getMe).toHaveBeenCalledTimes(2));
      await waitFor(() => expect(screen.getByTestId('check')).toHaveTextContent('null:true'));
    });

    it('a Retry the API refuses turns the blip into a real no', async () => {
      await bootOnAFailedCheck();
      getMe.mockRejectedValueOnce(Object.assign(new Error('forbidden'), { status: 403 }));
      await userEvent.click(screen.getByRole('button', { name: 'Retry' }));
      await waitFor(() => expect(screen.getByTestId('check')).toHaveTextContent('null:false'));
    });
  });

  it('does not re-gate the page when the session is re-announced on tab focus', async () => {
    // Supabase re-emits SIGNED_IN / TOKEN_REFRESHED when a tab regains focus.
    // Those events used to flip isRoleLoading, which made ProtectedRoute swap
    // the mounted page for a spinner and every route refetched.
    let handler: ((event: string, session: unknown) => void) | null = null;
    mockSupabase.auth.onAuthStateChange = vi.fn((cb: (event: string, session: unknown) => void) => {
      handler = cb;
      return { data: { subscription: { unsubscribe: vi.fn() } } };
    });
    mockSupabase.auth.getSession = vi
      .fn()
      .mockResolvedValue({ data: { session: mockSession }, error: null });
    getMe.mockResolvedValue({ userId: mockSession.user.id, email: 'recruiter@example.com', role: 'admin', active: true });

    const loadingFlips: boolean[] = [];
    function RoleGateProbe() {
      const { isRoleLoading, role } = useAuth();
      loadingFlips.push(isRoleLoading);
      return <div data-testid="probe">{isRoleLoading ? 'gating' : (role ?? 'null')}</div>;
    }
    render(
      <AuthProvider>
        <RoleGateProbe />
      </AuthProvider>,
    );
    await waitFor(() => expect(screen.getByTestId('probe')).toHaveTextContent('admin'));
    const callsBefore = getMe.mock.calls.length;
    loadingFlips.length = 0;

    await act(async () => {
      handler!('TOKEN_REFRESHED', mockSession);
    });
    await act(async () => {
      handler!('SIGNED_IN', mockSession);
    });
    await waitFor(() => expect(screen.getByTestId('probe')).toHaveTextContent('admin'));

    // Never gated again for the same user…
    expect(loadingFlips.every((flag) => flag === false)).toBe(true);
    // …a token refresh and a same-user SIGNED_IN each ask quietly (at most
    // once each, M045 S8) without the loading gate.
    expect(getMe.mock.calls.length - callsBefore).toBeLessThanOrEqual(2);
  });

  it('fails closed when a quiet role refresh is explicitly denied (403)', async () => {
    let handler: ((event: string, session: unknown) => void) | null = null;
    mockSupabase.auth.onAuthStateChange = vi.fn((cb: (event: string, session: unknown) => void) => {
      handler = cb;
      return { data: { subscription: { unsubscribe: vi.fn() } } };
    });
    mockSupabase.auth.getSession = vi
      .fn()
      .mockResolvedValue({ data: { session: mockSession }, error: null });
    getMe.mockResolvedValue({ userId: mockSession.user.id, email: 'recruiter@example.com', role: 'admin', active: true });
    renderWithProvider();
    await waitFor(() => expect(screen.getByTestId('role')).toHaveTextContent('admin'));

    // Allowlist entry revoked: the API now answers 403 to /api/me.
    getMe.mockRejectedValue(Object.assign(new Error('forbidden'), { status: 403 }));
    await act(async () => {
      handler!('SIGNED_IN', mockSession);
    });
    await waitFor(() => expect(screen.getByTestId('role')).toHaveTextContent('null'));
  });

  it('keeps the resolved role across a transient failure of a quiet refresh', async () => {
    let handler: ((event: string, session: unknown) => void) | null = null;
    mockSupabase.auth.onAuthStateChange = vi.fn((cb: (event: string, session: unknown) => void) => {
      handler = cb;
      return { data: { subscription: { unsubscribe: vi.fn() } } };
    });
    mockSupabase.auth.getSession = vi
      .fn()
      .mockResolvedValue({ data: { session: mockSession }, error: null });
    getMe.mockResolvedValue({ userId: mockSession.user.id, email: 'recruiter@example.com', role: 'admin', active: true });
    renderWithProvider();
    await waitFor(() => expect(screen.getByTestId('role')).toHaveTextContent('admin'));

    getMe.mockRejectedValue(Object.assign(new Error('network'), { status: 0 }));
    await act(async () => {
      handler!('SIGNED_IN', mockSession);
    });
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(screen.getByTestId('role')).toHaveTextContent('admin');
  });

  describe('retired MFA factor list (ADR-0011)', () => {
    /** A factor list that never answers: anything still waiting on it hangs. */
    const neverAnswers = () => new Promise(() => {});

    it('a hard load reaches /api/me without asking Supabase for factors', async () => {
      mockSupabase.auth.getSession = vi
        .fn()
        .mockResolvedValue({ data: { session: mockSession }, error: null });
      mockSupabase.auth.mfa.listFactors = vi.fn(neverAnswers);

      renderWithProvider();

      await waitFor(() => expect(screen.getByTestId('role')).toHaveTextContent('admin'));
      expect(getMe).toHaveBeenCalledTimes(1);
      expect(mockSupabase.auth.mfa.listFactors).not.toHaveBeenCalled();
      // AAL needs no network and stays tracked for observability.
      expect(screen.getByTestId('aal')).toHaveTextContent('aal1');
    });

    it('a password sign-in reaches /api/me without asking Supabase for factors', async () => {
      renderWithProvider();
      await waitFor(() => expect(screen.getByTestId('session')).toHaveTextContent('absent'));

      mockSupabase.auth.mfa.listFactors = vi.fn(neverAnswers);
      mockSupabase.auth.signInWithPassword = vi.fn().mockResolvedValue({
        data: { session: mockSession, user: mockSession.user },
        error: null,
      });
      mockSupabase.auth.getSession = vi
        .fn()
        .mockResolvedValue({ data: { session: mockSession }, error: null });

      await userEvent.click(screen.getByTestId('sign-in-btn'));

      await waitFor(() => expect(screen.getByTestId('role')).toHaveTextContent('admin'));
      expect(mockSupabase.auth.mfa.listFactors).not.toHaveBeenCalled();
    });

    it('a re-announced session on tab focus does not ask Supabase for factors', async () => {
      let handler: ((event: string, session: unknown) => void) | null = null;
      mockSupabase.auth.onAuthStateChange = vi.fn((cb: (event: string, session: unknown) => void) => {
        handler = cb;
        return { data: { subscription: { unsubscribe: vi.fn() } } };
      });
      mockSupabase.auth.getSession = vi
        .fn()
        .mockResolvedValue({ data: { session: mockSession }, error: null });
      mockSupabase.auth.mfa.listFactors = vi.fn(neverAnswers);

      renderWithProvider();
      await waitFor(() => expect(screen.getByTestId('role')).toHaveTextContent('admin'));

      await act(async () => {
        handler!('SIGNED_IN', mockSession);
      });

      expect(mockSupabase.auth.mfa.listFactors).not.toHaveBeenCalled();
    });

    it('a session revoked on the server still signs out on boot, through the 401 from /api/me', async () => {
      // listFactors called GET /auth/v1/user, and supabase-js clears its local
      // session when that says session_not_found. That was never the guarantee:
      // the API validates the token on every request and a 401 reaches here.
      // This pins the provider's half only: api-client.test.ts pins 401 -> event,
      // and app.e2e.ts drives the whole chain with the real client.
      mockSupabase.auth.getSession = vi
        .fn()
        .mockResolvedValue({ data: { session: mockSession }, error: null });
      getMe.mockImplementation(async () => {
        window.dispatchEvent(new CustomEvent('auth:unauthorized'));
        throw Object.assign(new Error('unauthorized'), { status: 401 });
      });

      renderWithProvider();

      await waitFor(() => expect(screen.getByTestId('session')).toHaveTextContent('absent'));
      expect(screen.getByTestId('authenticated')).toHaveTextContent('no');
      expect(screen.getByTestId('role')).toHaveTextContent('null');
      expect(mockSupabase.auth.signOut).toHaveBeenCalled();
    });
  });

  it('fails closed (role null) when /api/me cannot be loaded', async () => {
    mockSupabase.auth.getSession = vi
      .fn()
      .mockResolvedValue({ data: { session: mockSession }, error: null });
    mockSupabase.auth.mfa.getAuthenticatorAssuranceLevel = vi
      .fn()
      .mockResolvedValue(mockAal2Result);
    mockSupabase.auth.mfa.listFactors = vi.fn().mockResolvedValue({
      data: { all: [mockFactorVerified], totp: [mockFactorVerified], phone: [] },
      error: null,
    });
    getMe.mockRejectedValue(new Error('api down'));

    renderWithProvider();
    await waitFor(() => expect(screen.getByTestId('aal')).toHaveTextContent('aal2'));
    await waitFor(() => expect(screen.getByTestId('role')).toHaveTextContent('null'));
  });

  it('signs in and updates state', async () => {
    // Initial state: no session
    mockSupabase.auth.getSession = vi
      .fn()
      .mockResolvedValue({ data: { session: null }, error: null });

    renderWithProvider();
    await waitFor(() => {
      expect(screen.getByTestId('session')).toHaveTextContent('absent');
    });

    // After click, signIn triggers getSession which now returns session
    mockSupabase.auth.signInWithPassword = vi.fn().mockResolvedValue({
      data: { session: mockSession, user: mockSession.user },
      error: null,
    });
    mockSupabase.auth.getSession = vi
      .fn()
      .mockResolvedValue({ data: { session: mockSession }, error: null });
    mockSupabase.auth.mfa.getAuthenticatorAssuranceLevel = vi
      .fn()
      .mockResolvedValue(mockAal1Result);

    await userEvent.click(screen.getByTestId('sign-in-btn'));
    await waitFor(() => {
      expect(screen.getByTestId('user-email')).toHaveTextContent(
        'recruiter@example.com',
      );
    });
  });

  it('signs out and clears state', async () => {
    mockSupabase.auth.getSession = vi
      .fn()
      .mockResolvedValue({ data: { session: mockSession }, error: null });
    mockSupabase.auth.mfa.getAuthenticatorAssuranceLevel = vi
      .fn()
      .mockResolvedValue(mockAal1Result);

    renderWithProvider();
    await waitFor(() => {
      expect(screen.getByTestId('session')).toHaveTextContent('present');
    });

    await userEvent.click(screen.getByTestId('sign-out-btn'));
    await waitFor(() => {
      expect(screen.getByTestId('session')).toHaveTextContent('absent');
      expect(screen.getByTestId('aal')).toHaveTextContent('null');
    });
  });

  it('calls enrollMfa', async () => {
    mockSupabase.auth.mfa.enroll = vi.fn().mockResolvedValue({
      data: { id: 'factor-new', type: 'totp', totp: { secret: 'SECRET123', uri: 'otpauth://totp/test' } },
      error: null,
    });

    renderWithProvider();
    await waitFor(() => {
      expect(screen.getByTestId('session')).toBeInTheDocument();
    });

    await userEvent.click(screen.getByTestId('enroll-btn'));
    await waitFor(() => {
      expect(mockSupabase.auth.mfa.enroll).toHaveBeenCalledWith({
        factorType: 'totp',
      });
    });
  });

  it('calls challengeMfa which uses challengeAndVerify', async () => {
    mockSupabase.auth.mfa.challengeAndVerify = vi.fn().mockResolvedValue({
      data: { id: 'verify-ok' },
      error: null,
    });
    mockSupabase.auth.mfa.listFactors = vi.fn().mockResolvedValue({
      data: {
        all: [mockFactorVerified],
        totp: [mockFactorVerified],
        phone: [],
      },
      error: null,
    });

    renderWithProvider();
    await waitFor(() => {
      expect(screen.getByTestId('session')).toBeInTheDocument();
    });

    await userEvent.click(screen.getByTestId('challenge-btn'));
    await waitFor(() => {
      expect(mockSupabase.auth.mfa.challengeAndVerify).toHaveBeenCalled();
    });
  });

  it('handles signInWithSSO for allowed providers', async () => {
    // Set env var
    import.meta.env.VITE_SSO_PROVIDERS = 'google,github';
    mockSupabase.auth.signInWithOAuth = vi
      .fn()
      .mockResolvedValue({ data: {}, error: null });

    renderWithProvider();
    await waitFor(() => {
      expect(screen.getByTestId('session')).toBeInTheDocument();
    });

    await userEvent.click(screen.getByTestId('sso-btn'));
    await waitFor(() => {
      expect(mockSupabase.auth.signInWithOAuth).toHaveBeenCalledWith({
        provider: 'google',
        options: { redirectTo: window.location.origin },
      });
    });

    // Cleanup
    delete import.meta.env.VITE_SSO_PROVIDERS;
  });

  it('asks the identity provider to return to an allowlisted deep link', async () => {
    // The IdP round trip is a full-page navigation, so the destination has to
    // ride on the redirect URL — re-validated here, never taken on trust.
    import.meta.env.VITE_SSO_PROVIDERS = 'google';
    mockSupabase.auth.signInWithOAuth = vi.fn().mockResolvedValue({ data: {}, error: null });

    renderWithProvider();
    await waitFor(() => expect(screen.getByTestId('session')).toBeInTheDocument());

    await userEvent.click(screen.getByTestId('sso-return-btn'));
    await waitFor(() => {
      expect(mockSupabase.auth.signInWithOAuth).toHaveBeenCalledWith({
        provider: 'google',
        options: {
          redirectTo: `${window.location.origin}/ashby/review/11111111-1111-4111-8111-111111111111`,
        },
      });
    });

    delete import.meta.env.VITE_SSO_PROVIDERS;
  });

  it('never lets a caller-supplied return-to become an off-origin redirect', async () => {
    import.meta.env.VITE_SSO_PROVIDERS = 'google';
    mockSupabase.auth.signInWithOAuth = vi.fn().mockResolvedValue({ data: {}, error: null });

    renderWithProvider();
    await waitFor(() => expect(screen.getByTestId('session')).toBeInTheDocument());

    await userEvent.click(screen.getByTestId('sso-hostile-btn'));
    await waitFor(() => {
      expect(mockSupabase.auth.signInWithOAuth).toHaveBeenCalledWith({
        provider: 'google',
        options: { redirectTo: window.location.origin },
      });
    });
    const call = mockSupabase.auth.signInWithOAuth.mock.calls[0][0];
    expect(call.options.redirectTo).not.toContain('evil.example');

    delete import.meta.env.VITE_SSO_PROVIDERS;
  });
});

/**
 * M039: the shared viewer principal comes from GET /api/me's own `principal`
 * field, in ONE call. A 403 from /api/me is the
 * blocked state again; a network error or a 5xx is the Retry state.
 */
describe('AuthProvider principal (M039)', () => {
  const err = (status: number | undefined) => Object.assign(new Error(`status ${status}`), { status });
  const admin = { userId: 'user-1', email: 'recruiter@example.com', role: 'admin', active: true };
  const staffAdmin = { ...admin, principal: 'staff' };
  // The API answers a shared viewer with the read-only role; the client never keeps it as an app role.
  const shared = { userId: 'user-1', email: 'person@interviewkickstart.com', role: 'viewer', active: true, principal: 'shared_viewer' };

  function Probe() {
    const { principal, role, roleCheckFailed, isLoading, isRoleLoading, signOut } = useAuth();
    const isShared = useIsSharedViewer();
    return (
      <>
        <div data-testid="principal">
          {isLoading || isRoleLoading ? 'loading' : `${principal ?? 'null'}:${role ?? 'null'}:${roleCheckFailed}`}
        </div>
        <div data-testid="is-shared">{String(isShared)}</div>
        <button onClick={() => void signOut()}>Sign out</button>
      </>
    );
  }

  let handler: ((event: string, session: unknown) => void) | null = null;

  beforeEach(() => {
    setupMockSupabase();
    vi.clearAllMocks();
    handler = null;
    mockSupabase.auth.getSession = vi.fn().mockResolvedValue({ data: { session: mockSession }, error: null });
    mockSupabase.auth.onAuthStateChange = vi.fn((cb: (event: string, session: unknown) => void) => {
      handler = cb;
      return { data: { subscription: { unsubscribe: vi.fn() } } };
    });
    getMe.mockResolvedValue(admin);
  });

  async function boot(expected: string) {
    render(
      <AuthProvider>
        <Probe />
      </AuthProvider>,
    );
    await waitFor(() => expect(screen.getByTestId('principal')).toHaveTextContent(expected));
  }

  const announce = (event: string, session: unknown = mockSession) => act(async () => handler!(event, session));

  it('a staff answer with no principal field (an older API) is staff', async () => {
    await boot('staff:admin:false');
    expect(screen.getByTestId('is-shared')).toHaveTextContent('false');
  });

  it("a staff answer that says principal 'staff' is staff", async () => {
    getMe.mockResolvedValue(staffAdmin);
    await boot('staff:admin:false');
  });

  it("principal 'shared_viewer' from /api/me is a shared viewer with no app role, from one call", async () => {
    getMe.mockResolvedValue(shared);
    await boot('shared_viewer:null:false');
    expect(screen.getByTestId('is-shared')).toHaveTextContent('true');
    expect(getMe).toHaveBeenCalledTimes(1);
  });

  it('a 403 from /api/me is the blocked state again, never a shared viewer', async () => {
    getMe.mockRejectedValue(err(403));
    await boot('null:null:false');
    expect(screen.getByTestId('is-shared')).toHaveTextContent('false');
  });

  it("a 401 from /api/me keeps today's sign-out", async () => {
    getMe.mockImplementation(async () => {
      window.dispatchEvent(new CustomEvent('auth:unauthorized'));
      throw err(401);
    });
    await boot('null:null:false');
    expect(mockSupabase.auth.signOut).toHaveBeenCalled();
  });

  it.each([500, 503, 0, undefined, 429, 404])('a %s from /api/me is the Retry state', async (status) => {
    getMe.mockRejectedValue(err(status));
    await boot('null:null:true');
  });

  it('signing out resets the principal', async () => {
    getMe.mockResolvedValue(shared);
    await boot('shared_viewer:null:false');
    await userEvent.click(screen.getByRole('button', { name: 'Sign out' }));
    await waitFor(() => expect(screen.getByTestId('principal')).toHaveTextContent('null:null:false'));
  });

  it('a SIGNED_OUT event resets the principal', async () => {
    getMe.mockResolvedValue(shared);
    await boot('shared_viewer:null:false');
    await announce('SIGNED_OUT', null);
    await waitFor(() => expect(screen.getByTestId('principal')).toHaveTextContent('null:null:false'));
  });

  it('a different user is re-decided behind the gate: a shared viewer then a staff user', async () => {
    getMe.mockResolvedValue(shared);
    await boot('shared_viewer:null:false');
    getMe.mockResolvedValue({ ...admin, userId: 'user-2' });
    await announce('SIGNED_IN', { ...mockSession, user: { ...mockSession.user, id: 'user-2' } });
    await waitFor(() => expect(screen.getByTestId('principal')).toHaveTextContent('staff:admin:false'));
  });

  it('a different user whose check fails is not left a shared viewer', async () => {
    getMe.mockResolvedValue(shared);
    await boot('shared_viewer:null:false');
    getMe.mockRejectedValue(err(503));
    await announce('SIGNED_IN', { ...mockSession, user: { ...mockSession.user, id: 'user-2' } });
    await waitFor(() => expect(screen.getByTestId('principal')).toHaveTextContent('null:null:true'));
  });

  describe('the quiet refresh when the tab regains focus', () => {
    it('keeps a shared viewer in place without the loading gate', async () => {
      getMe.mockResolvedValue(shared);
      const seen: string[] = [];
      function Gate() {
        const { isRoleLoading, principal } = useAuth();
        seen.push(isRoleLoading ? 'gating' : String(principal));
        return null;
      }
      render(
        <AuthProvider>
          <Probe />
          <Gate />
        </AuthProvider>,
      );
      await waitFor(() => expect(screen.getByTestId('principal')).toHaveTextContent('shared_viewer:null:false'));
      seen.length = 0;
      await announce('SIGNED_IN');
      await waitFor(() => expect(getMe).toHaveBeenCalledTimes(2));
      expect(screen.getByTestId('principal')).toHaveTextContent('shared_viewer:null:false');
      expect(seen.every((value) => value === 'shared_viewer')).toBe(true);
    });

    it('keeps a shared viewer across a transport failure', async () => {
      getMe.mockResolvedValue(shared);
      await boot('shared_viewer:null:false');
      getMe.mockRejectedValue(err(0));
      await announce('SIGNED_IN');
      await new Promise((resolve) => setTimeout(resolve, 20));
      expect(screen.getByTestId('principal')).toHaveTextContent('shared_viewer:null:false');
    });

    it('drops a shared viewer /api/me now refuses (switched off)', async () => {
      getMe.mockResolvedValue(shared);
      await boot('shared_viewer:null:false');
      getMe.mockRejectedValue(err(403));
      await announce('SIGNED_IN');
      await waitFor(() => expect(screen.getByTestId('principal')).toHaveTextContent('null:null:false'));
    });

    it('keeps a staff user across a transport failure', async () => {
      await boot('staff:admin:false');
      getMe.mockRejectedValue(err(0));
      await announce('SIGNED_IN');
      await new Promise((resolve) => setTimeout(resolve, 20));
      expect(screen.getByTestId('principal')).toHaveTextContent('staff:admin:false');
    });

    it('a staff user refused by /api/me is denied, never a shared viewer', async () => {
      await boot('staff:admin:false');
      getMe.mockRejectedValue(err(403));
      await announce('SIGNED_IN');
      await waitFor(() => expect(screen.getByTestId('principal')).toHaveTextContent('null:null:false'));
    });

    it('a staff user whose role was removed, and whom /api/me now calls a shared viewer, becomes one', async () => {
      await boot('staff:admin:false');
      getMe.mockResolvedValue(shared);
      await announce('SIGNED_IN');
      await waitFor(() => expect(screen.getByTestId('principal')).toHaveTextContent('shared_viewer:null:false'));
    });
  });
});

describe('getSsoProviders', () => {
  it('returns empty array when env var is not set', () => {
    delete import.meta.env.VITE_SSO_PROVIDERS;
    expect(getSsoProviders()).toEqual([]);
  });

  it('parses comma-separated providers', () => {
    import.meta.env.VITE_SSO_PROVIDERS = 'google, github, microsoft';
    expect(getSsoProviders()).toEqual(['google', 'github', 'microsoft']);
  });

  it('returns empty array for empty string', () => {
    import.meta.env.VITE_SSO_PROVIDERS = '';
    expect(getSsoProviders()).toEqual([]);
  });

  it('trims whitespace and lowercases', () => {
    import.meta.env.VITE_SSO_PROVIDERS = '  Google , GITHub  ';
    expect(getSsoProviders()).toEqual(['google', 'github']);
  });

  afterEach(() => {
    delete import.meta.env.VITE_SSO_PROVIDERS;
  });
});

describe('useAuth throws outside provider', () => {
  it('throws error when used without AuthProvider', () => {
    // Suppress expected error
    (globalThis as any).__allowConsole?.(/useAuth must be used within an AuthProvider/);

    function BadComponent() {
      useAuth();
      return null;
    }

    expect(() => render(<BadComponent />)).toThrow(
      'useAuth must be used within an AuthProvider',
    );
  });
});

// ── HIKU company-email UX helper (real module, real behavior) ────────

describe('isCompanyEmail / ALLOWED_EMAIL_DOMAINS (UX-only helpers)', () => {
  it('exports exactly the two company domains, frozen, and their copy label (0133)', () => {
    expect([...ALLOWED_EMAIL_DOMAINS]).toEqual(['interviewkickstart.com', 'dexity.com']);
    expect(Object.isFrozen(ALLOWED_EMAIL_DOMAINS)).toBe(true);
    expect(COMPANY_EMAIL_DOMAINS_LABEL).toBe('@interviewkickstart.com or @dexity.com');
  });

  it('accepts the new company domain dexity.com (case/whitespace/display-name tolerant)', () => {
    expect(isCompanyEmail('christo.b@dexity.com')).toBe(true);
    expect(isCompanyEmail('  Christo.B@Dexity.COM ')).toBe(true);
    expect(isCompanyEmail('Christo B <christo.b@dexity.com>')).toBe(true);
  });

  it('rejects dexity.com subdomain, suffix and lookalike tricks', () => {
    expect(isCompanyEmail('a@mail.dexity.com')).toBe(false);
    expect(isCompanyEmail('a@dexity.com.evil.test')).toBe(false);
    expect(isCompanyEmail('a@notdexity.com')).toBe(false);
    expect(isCompanyEmail('a@dеxity.com')).toBe(false); // Cyrillic е
  });

  it('accepts exact company-domain emails (case/whitespace tolerant)', () => {
    expect(isCompanyEmail('gopu.nair@interviewkickstart.com')).toBe(true);
    expect(isCompanyEmail('  GOPU.NAIR@InterviewKickStart.COM  ')).toBe(true);
  });

  it('rejects non-company domains and domain tricks', () => {
    expect(isCompanyEmail('gopu@gmail.com')).toBe(false);
    expect(isCompanyEmail('gopu@outlook.com')).toBe(false);
    expect(isCompanyEmail('gopu@interviewkickstart.com.evil.test')).toBe(false);
    expect(isCompanyEmail('gopu@sub.interviewkickstart.com')).toBe(false);
    expect(isCompanyEmail('gopu@notinterviewkickstart.com')).toBe(false);
  });

  it('rejects multi-@, unicode lookalikes, and empty input', () => {
    expect(isCompanyEmail('a@b@interviewkickstart.com')).toBe(false);
    expect(isCompanyEmail('gopu＠interviewkickstart.com')).toBe(false);
    expect(isCompanyEmail('gopu@interviewkіckstart.com')).toBe(false); // Cyrillic і
    expect(isCompanyEmail('')).toBe(false);
    expect(isCompanyEmail(null as unknown as string)).toBe(false);
  });

  it('strips a display-name wrapper like the server-side normalizer', () => {
    expect(isCompanyEmail('Gopu Nair <gopu.nair@interviewkickstart.com>')).toBe(true);
  });
});

/**
 * M045 S8: the provider keeps the /api/me answer it was given (`me`, `useAuthMe`), so no page asks
 * /api/me again. It is set and cleared with the role and principal, and keeps its identity across a quiet
 * re-check that answers the same, so a page effect keyed on it does not run again.
 */
describe('AuthProvider me (M045 S8)', () => {
  const err = (status: number | undefined) => Object.assign(new Error(`status ${status}`), { status });
  const admin = { userId: 'user-1', email: 'recruiter@example.com', role: 'admin', active: true };
  const shared = { userId: 'user-1', email: 'person@example.com', role: 'viewer', active: true, principal: 'shared_viewer' };

  const held: Array<ReturnType<typeof useAuthMe>> = [];
  function Probe() {
    const me = useAuthMe();
    const role = useAuthRole();
    const { isLoading, isRoleLoading, signOut } = useAuth();
    held.push(me);
    return (
      <>
        <div data-testid="me">
          {isLoading || isRoleLoading ? 'loading' : me ? `${me.userId}:${me.role}:${role ?? 'null'}` : `none:${role ?? 'null'}`}
        </div>
        <button onClick={() => void signOut()}>Sign out</button>
      </>
    );
  }

  let handler: ((event: string, session: unknown) => void) | null = null;

  beforeEach(() => {
    setupMockSupabase();
    vi.clearAllMocks();
    held.length = 0;
    handler = null;
    mockSupabase.auth.getSession = vi.fn().mockResolvedValue({ data: { session: mockSession }, error: null });
    mockSupabase.auth.onAuthStateChange = vi.fn((cb: (event: string, session: unknown) => void) => {
      handler = cb;
      return { data: { subscription: { unsubscribe: vi.fn() } } };
    });
    getMe.mockResolvedValue(admin);
  });

  async function boot(expected: string) {
    render(
      <AuthProvider>
        <Probe />
      </AuthProvider>,
    );
    await waitFor(() => expect(screen.getByTestId('me')).toHaveTextContent(expected));
  }

  const announce = (event: string, session: unknown = mockSession) => act(async () => handler!(event, session));
  const last = () => held[held.length - 1];

  it('holds the staff answer as sent, from one /api/me call', async () => {
    getMe.mockResolvedValue({ ...admin, legacyBrowserScreeningEnabled: false });
    await boot('user-1:admin:admin');
    expect(last()).toEqual({ ...admin, legacyBrowserScreeningEnabled: false });
    expect(getMe).toHaveBeenCalledTimes(1);
  });

  it("holds a shared viewer's answer as sent, while the role stays null", async () => {
    getMe.mockResolvedValue(shared);
    await boot('user-1:viewer:null');
    expect(last()?.principal).toBe('shared_viewer');
  });

  it.each([[403, 'denied'], [503, 'failed']])('holds nothing after a %s (%s)', async (status) => {
    getMe.mockRejectedValue(err(status));
    await boot('none:null');
  });

  it('keeps the same object across a quiet re-check that answers the same', async () => {
    await boot('user-1:admin:admin');
    const before = last();
    getMe.mockResolvedValue({ ...admin });
    await announce('SIGNED_IN');
    await waitFor(() => expect(getMe).toHaveBeenCalledTimes(2));
    await act(async () => { await Promise.resolve(); });
    expect(last()).toBe(before);
  });

  it('takes the new answer when a quiet re-check answers differently', async () => {
    await boot('user-1:admin:admin');
    getMe.mockResolvedValue({ ...admin, role: 'interviewer' });
    await announce('SIGNED_IN');
    await waitFor(() => expect(screen.getByTestId('me')).toHaveTextContent('user-1:interviewer:interviewer'));
  });

  it('takes the new answer when only the R1 switch changed', async () => {
    await boot('user-1:admin:admin');
    getMe.mockResolvedValue({ ...admin, r1: true });
    await announce('SIGNED_IN');
    await waitFor(() => expect(last()).toMatchObject({ r1: true }));
  });

  it('keeps the answer across a transport failure on a quiet re-check', async () => {
    await boot('user-1:admin:admin');
    const before = last();
    getMe.mockRejectedValue(err(0));
    await announce('SIGNED_IN');
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(screen.getByTestId('me')).toHaveTextContent('user-1:admin:admin');
    expect(last()).toBe(before);
  });

  it('drops the answer when a quiet re-check is refused', async () => {
    await boot('user-1:admin:admin');
    getMe.mockRejectedValue(err(403));
    await announce('SIGNED_IN');
    await waitFor(() => expect(screen.getByTestId('me')).toHaveTextContent('none:null'));
  });

  it('drops the answer on sign-out and on a SIGNED_OUT event', async () => {
    await boot('user-1:admin:admin');
    await userEvent.click(screen.getByRole('button', { name: 'Sign out' }));
    await waitFor(() => expect(screen.getByTestId('me')).toHaveTextContent('none:null'));
    cleanup();
    held.length = 0;
    await boot('user-1:admin:admin');
    await announce('SIGNED_OUT', null);
    await waitFor(() => expect(screen.getByTestId('me')).toHaveTextContent('none:null'));
  });

  it('is null outside a provider', () => {
    function Bare() {
      return <div data-testid="bare">{String(useAuthMe())}</div>;
    }
    render(<Bare />);
    expect(screen.getByTestId('bare')).toHaveTextContent('null');
  });
});

/**
 * M045 S8 review: the quiet re-check runs on a token refresh too (about once an hour), and an answer that
 * lands after the session moved to another user is dropped.
 */
describe('AuthProvider quiet re-check (M045 S8 review)', () => {
  const admin = { userId: 'user-1', email: 'recruiter@example.com', role: 'admin', active: true };
  const userTwo = { ...mockSession, user: { ...mockSession.user, id: 'user-2' } };

  function Probe() {
    const me = useAuthMe();
    const { role, isRoleLoading } = useAuth();
    return <div data-testid="who">{isRoleLoading ? 'gating' : `${me?.userId ?? 'none'}:${role ?? 'null'}`}</div>;
  }

  let handler: ((event: string, session: unknown) => void) | null = null;

  beforeEach(() => {
    setupMockSupabase();
    vi.clearAllMocks();
    handler = null;
    mockSupabase.auth.getSession = vi.fn().mockResolvedValue({ data: { session: mockSession }, error: null });
    mockSupabase.auth.onAuthStateChange = vi.fn((cb: (event: string, session: unknown) => void) => {
      handler = cb;
      return { data: { subscription: { unsubscribe: vi.fn() } } };
    });
    getMe.mockResolvedValue(admin);
  });

  async function boot() {
    render(
      <AuthProvider>
        <Probe />
      </AuthProvider>,
    );
    await waitFor(() => expect(screen.getByTestId('who')).toHaveTextContent('user-1:admin'));
  }

  it('a token refresh re-reads the role quietly and picks up a change, never gating', async () => {
    await boot();
    const seen: string[] = [];
    const observer = new MutationObserver(() => seen.push(screen.getByTestId('who').textContent ?? ''));
    observer.observe(screen.getByTestId('who'), { childList: true, characterData: true, subtree: true });
    getMe.mockResolvedValue({ ...admin, role: 'interviewer' });
    await act(async () => handler!('TOKEN_REFRESHED', mockSession));
    await waitFor(() => expect(screen.getByTestId('who')).toHaveTextContent('user-1:interviewer'));
    observer.disconnect();
    expect(getMe).toHaveBeenCalledTimes(2);
    expect(seen).not.toContain('gating');
  });

  it('a token refresh before any role is resolved asks nothing', async () => {
    getMe.mockReturnValue(new Promise(() => {}));
    render(
      <AuthProvider>
        <Probe />
      </AuthProvider>,
    );
    await waitFor(() => expect(getMe).toHaveBeenCalledTimes(1));
    await act(async () => handler!('TOKEN_REFRESHED', mockSession));
    expect(getMe).toHaveBeenCalledTimes(1);
  });

  it("drops a quiet answer for user A that lands after a gated check for user B", async () => {
    await boot();
    let answerForA: (value: unknown) => void = () => undefined;
    getMe.mockReturnValueOnce(new Promise((resolve) => { answerForA = resolve; }));
    // A's quiet re-check goes out (tab focus), and is slow.
    await act(async () => handler!('SIGNED_IN', mockSession));
    // B signs in on the same tab: a gated check, answered at once.
    getMe.mockResolvedValueOnce({ ...admin, userId: 'user-2', role: 'interviewer' });
    await act(async () => handler!('SIGNED_IN', userTwo));
    await waitFor(() => expect(screen.getByTestId('who')).toHaveTextContent('user-2:interviewer'));
    // Now A's answer lands, late.
    await act(async () => answerForA(admin));
    await act(async () => { await new Promise((resolve) => setTimeout(resolve, 20)); });
    expect(screen.getByTestId('who')).toHaveTextContent('user-2:interviewer');
  });

  it('drops a late quiet answer that would deny after the session moved to another user', async () => {
    await boot();
    let refuseA: (reason: unknown) => void = () => undefined;
    getMe.mockReturnValueOnce(new Promise((_resolve, reject) => { refuseA = reject; }));
    await act(async () => handler!('SIGNED_IN', mockSession));
    getMe.mockResolvedValueOnce({ ...admin, userId: 'user-2', role: 'viewer' });
    await act(async () => handler!('SIGNED_IN', userTwo));
    await waitFor(() => expect(screen.getByTestId('who')).toHaveTextContent('user-2:viewer'));
    await act(async () => refuseA(Object.assign(new Error('forbidden'), { status: 403 })));
    await act(async () => { await new Promise((resolve) => setTimeout(resolve, 20)); });
    expect(screen.getByTestId('who')).toHaveTextContent('user-2:viewer');
  });
});

/**
 * The sign-in library announces a return from Google right after the restored session was read, while the first
 * GET /api/me is still open. One answer serves both; another person, or a new sign-in, always asks again.
 */
describe('AuthProvider asks one question at a time', () => {
  const admin = { userId: 'user-1', email: 'recruiter@example.com', role: 'admin', active: true };
  const userTwo = { ...mockSession, user: { ...mockSession.user, id: 'user-2' } };
  const settle = () => act(async () => { await new Promise((resolve) => setTimeout(resolve, 20)); });

  function Probe() {
    const { role, isLoading, isRoleLoading, roleCheckFailed, me } = useAuth();
    return (
      <div data-testid="who" data-failed={roleCheckFailed || undefined}>
        {isLoading || isRoleLoading ? 'gating' : `${me?.userId ?? 'none'}:${role ?? 'null'}`}
      </div>
    );
  }

  let announce: (event: string, session: unknown) => Promise<void>;
  let answers: Array<{ resolve: (value: unknown) => void; reject: (reason: unknown) => void }>;
  const onSession = vi.fn();

  beforeEach(async () => {
    setupMockSupabase();
    vi.clearAllMocks();
    answers = [];
    getMe.mockImplementation(() => new Promise((resolve, reject) => { answers.push({ resolve, reject }); }));
    mockSupabase.auth.getSession = vi.fn().mockResolvedValue({ data: { session: mockSession }, error: null });
    mockSupabase.auth.onAuthStateChange = vi.fn((cb: (event: string, session: unknown) => void) => {
      announce = (event, session) => act(async () => cb(event, session));
      return { data: { subscription: { unsubscribe: vi.fn() } } };
    });
  });

  async function open() {
    render(<AuthProvider onSession={onSession}><Probe /></AuthProvider>);
    await waitFor(() => expect(answers).toHaveLength(1));
  }

  it('the announcement of the same person waits for the answer that is already on its way', async () => {
    await open();
    await announce('SIGNED_IN', mockSession);
    await settle();
    expect(answers).toHaveLength(1);
    expect(screen.getByTestId('who')).toHaveTextContent('gating');
    await act(async () => answers[0]!.resolve(admin));
    await waitFor(() => expect(screen.getByTestId('who')).toHaveTextContent('user-1:admin'));
    // The next one is a new question.
    await announce('SIGNED_IN', mockSession);
    await waitFor(() => expect(answers).toHaveLength(2));
  });

  it('a refusal counts for both, and lets nobody in', async () => {
    await open();
    await announce('SIGNED_IN', mockSession);
    await act(async () => answers[0]!.reject(Object.assign(new Error('no'), { status: 403 })));
    await settle();
    expect(answers).toHaveLength(1);
    expect(screen.getByTestId('who')).toHaveTextContent('none:null');
  });

  const viewer = { ...admin, userId: 'user-2', role: 'viewer' };
  const who = () => screen.getByTestId('who');
  const answer = async (index: number, value: unknown) => {
    await act(async () => answers[index]!.resolve(value));
    await settle();
  };
  const fail = async (index: number) => {
    await act(async () => answers[index]!.reject(Object.assign(new Error('no answer'), { status: 503 })));
    await settle();
  };

  it('another person is asked for on their own, and a late answer about the first one is dropped', async () => {
    await open();
    await announce('SIGNED_IN', userTwo);
    await waitFor(() => expect(answers).toHaveLength(2));
    await answer(0, admin);
    expect(who()).toHaveTextContent('gating');
    await answer(1, viewer);
    expect(who()).toHaveTextContent('user-2:viewer');
  });

  it('the late answer is dropped as well when it comes last', async () => {
    await open();
    await announce('SIGNED_IN', userTwo);
    await waitFor(() => expect(answers).toHaveLength(2));
    await answer(1, viewer);
    await answer(0, admin);
    expect(who()).toHaveTextContent('user-2:viewer');
  });

  it('after a sign-out the same person is asked for again, and the old answer opens nothing', async () => {
    await open();
    await announce('SIGNED_OUT', null);
    await announce('SIGNED_IN', mockSession);
    await waitFor(() => expect(answers).toHaveLength(2));
    await answer(0, admin);
    expect(who()).toHaveTextContent('gating');
    await answer(1, { ...admin, role: 'viewer' });
    expect(who()).toHaveTextContent('user-1:viewer');
  });

  it('back to the first person while the second is still asked for: the gate opens for the first', async () => {
    await open();
    await answer(0, admin);
    await announce('SIGNED_IN', userTwo);
    await announce('SIGNED_IN', mockSession);
    await waitFor(() => expect(answers).toHaveLength(3));
    await answer(1, viewer);
    expect(who()).toHaveTextContent('gating');
    await answer(2, admin);
    expect(who()).toHaveTextContent('user-1:admin');
  });

  it('a question that hangs does not hold back the next one, and its late failure closes nothing', async () => {
    await open();
    await fail(0);
    expect(who()).toHaveTextContent('none:null');
    const now = vi.spyOn(Date, 'now');
    try {
      const start = Date.now();
      now.mockReturnValue(start);
      await announce('SIGNED_IN', mockSession);
      now.mockReturnValue(start + SHARE_QUESTION_MS);
      await announce('SIGNED_IN', mockSession);
      expect(answers).toHaveLength(2);
      now.mockReturnValue(start + SHARE_QUESTION_MS + 1);
      await announce('SIGNED_IN', mockSession);
      expect(answers).toHaveLength(3);
      await answer(2, admin);
      expect(who()).toHaveTextContent('user-1:admin');
      await fail(1);
      expect(who()).toHaveTextContent('user-1:admin');
    } finally {
      now.mockRestore();
    }
  });

  it('neither does the very first question of a page load', async () => {
    await open();
    const now = vi.spyOn(Date, 'now');
    try {
      now.mockReturnValue(Date.now() + SHARE_QUESTION_MS + 1);
      await announce('SIGNED_IN', mockSession);
      expect(answers).toHaveLength(2);
      expect(who()).toHaveTextContent('gating');
      await answer(1, admin);
      expect(who()).toHaveTextContent('user-1:admin');
      await fail(0);
      expect(who()).toHaveTextContent('user-1:admin');
    } finally {
      now.mockRestore();
    }
  });

  it('a newer question that fails closes nothing an older one has opened since', async () => {
    await open();
    const now = vi.spyOn(Date, 'now');
    try {
      now.mockReturnValue(Date.now() + SHARE_QUESTION_MS + 1);
      await announce('SIGNED_IN', mockSession);
      expect(answers).toHaveLength(2);
      await answer(0, admin);
      expect(who()).toHaveTextContent('user-1:admin');
      await fail(1);
      expect(who()).toHaveTextContent('user-1:admin');
      expect(who()).not.toHaveAttribute('data-failed');
    } finally {
      now.mockRestore();
    }
  });

  it('a quiet answer about the person who is back opens the gate, also while the newest question hangs', async () => {
    await open();
    await answer(0, admin);
    await announce('SIGNED_IN', mockSession);
    await announce('SIGNED_IN', userTwo);
    await announce('SIGNED_IN', mockSession);
    expect(answers).toHaveLength(4);
    expect(who()).toHaveTextContent('gating');
    await answer(1, admin);
    expect(who()).toHaveTextContent('user-1:admin');
  });

  it('tells the page once that there is a session, before the answer; never without one', async () => {
    await open();
    expect(onSession).toHaveBeenCalledTimes(1);
    expect(screen.getByTestId('who')).toHaveTextContent('gating');
    cleanup();
    mockSupabase.auth.getSession = vi.fn().mockResolvedValue({ data: { session: null }, error: null });
    render(<AuthProvider onSession={onSession}><Probe /></AuthProvider>);
    await waitFor(() => expect(screen.getByTestId('who')).toHaveTextContent('none:null'));
    expect(onSession).toHaveBeenCalledTimes(1);
  });
});
