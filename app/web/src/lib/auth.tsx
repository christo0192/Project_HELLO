/**
 * Auth context, provider, and hooks for the recruiter dashboard.
 *
 * Provides:
 *   - Email/password sign-in via Supabase
 *   - Session restoration on page load via `getSession()`
 *   - Google OAuth initiation from an allowlisted provider env value
 *   - Authoritative role resolution via GET /api/me
 *   - Session cleanup on 401 (via auth:unauthorized event)
 *   - Logout clears subscriptions and app state
 *
 * Public signup is NOT supported — only existing recruiter accounts.
 *
 * ── Authentication model (ADR-0011) ───────────────────────────────────
 * Single factor: NO MFA. A valid Supabase session authenticates the user;
 * authorization is an ACTIVE entry in the server-held email allowlist plus
 * the role held there, enforced by the API on every request. Nothing here
 * is authorization — the API is always authoritative.
 *
 * `aal` is still tracked for observability but is NOT an access input, and
 * `needsMfa` is retained as a constant `false` so consumers keep compiling.
 * Reinstating MFA means restoring the gate here AND in the API's
 * verifyToken()/resolveFullAuth() together, plus re-enabling enrollment in
 * Supabase config, plus loading the enrolled factors into `factors` again
 * (no path loads them today: that call cost every hard load 110-500 ms before
 * GET /api/me for a value nothing read).
 *
 * ── Role resolution ──────────────────────────────────────────────────
 * `isRoleLoading` is true while GET /api/me is in flight. ProtectedRoute
 * must render a loading state (never children) while it is true, so no
 * recruiter/candidate data is shown before the role resolves. A resolved
 * `role === null` means /api/me failed or denied — fail closed.
 */

import {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useMemo,
  useRef,
  useState,
} from 'react';
import type { AuthError, Session, User } from '@supabase/supabase-js';
import { supabase } from './supabase';
import { api } from '../api';
import { AUTH_UNAUTHORIZED_EVENT } from './api-client';
import { sanitizeReturnTo } from './return-to';
import type { MeResponse } from '../types';

/* ── Types ─────────────────────────────────────────────────────────── */

export type AAL = 'aal1' | 'aal2' | null;
export type MembershipRole = 'admin' | 'interviewer' | 'viewer';
/**
 * M039: what kind of person the session is. `staff` has an app role (`role`);
 * `shared_viewer` is an organisation Google account with no app role, who may
 * open shared candidate links and nothing else. Never an app role.
 */
export type Principal = 'staff' | 'shared_viewer';

export interface MfaFactor {
  id: string;
  type: 'totp';
}

export interface AuthState {
  /** Current Supabase session (null if not authenticated). */
  session: Session | null;
  /** Current user (null if not authenticated). */
  user: User | null;
  /** Authenticator Assurance Level — null before session is checked. */
  aal: AAL;
  /** True while initial session check or sign-in is in progress. */
  isLoading: boolean;
  /**
   * Always false — MFA was removed in ADR-0011. Retained so existing
   * consumers keep compiling; do not reintroduce a gate on this without
   * also restoring the API-side gates.
   */
  needsMfa: boolean;
  /** True if the user has a valid session (single factor — ADR-0011). */
  isAuthenticated: boolean;
  /**
   * Always empty — MFA was removed in ADR-0011 and the factors are not loaded.
   * Retained, like `needsMfa`, so the unrouted MFA pages keep compiling.
   */
  factors: MfaFactor[];
  /**
   * Authoritative role from GET /api/me (server-held allowlist role).
   * Never derived from editable app_metadata. Null while unresolved or when
   * /api/me failed/denied (fail closed).
   */
  role: MembershipRole | null;
  /**
   * M039: `staff` when GET /api/me answered 200; `shared_viewer` when it
   * answered 403 and GET /api/shared/me then answered 200; null otherwise
   * (unresolved, denied, or the check failed). Reset on sign-out and on a
   * change of user. A shared viewer's `role` is always null.
   */
  principal: Principal | null;
  /**
   * True while GET /api/me is in flight. Guards against rendering any
   * recruiter/candidate data before the role resolves.
   */
  isRoleLoading: boolean;
  /**
   * True when GET /api/me failed for a reason that is not a denial: a network
   * blip, or a 5xx. `role` is still null, so nothing renders, but the guard can
   * say so with a Retry instead of calling it "Access denied".
   */
  roleCheckFailed: boolean;
  /** Re-run the check behind `roleCheckFailed`. */
  retryRoleCheck: () => Promise<void>;

  /** Sign in with email and password. */
  signIn: (email: string, password: string) => Promise<{ error: AuthError | null }>;
  /** Sign out — clears subscriptions and app state. */
  signOut: () => Promise<void>;
  /** Initiate SSO OAuth with a configured provider. */
  signInWithSSO: (provider: string, returnTo?: string) => Promise<void>;
  /** Enroll a TOTP MFA factor. */
  enrollMfa: () => Promise<{
    error: AuthError | null;
    factor?: MfaFactor;
    totpUri?: string;
    secret?: string;
  }>;
  /** Challenge an MFA factor with a TOTP code. */
  challengeMfa: (code: string) => Promise<{
    error: AuthError | null;
    verified: boolean;
  }>;
  /** Refresh the AAL and the authoritative role. */
  refreshSession: () => Promise<void>;
}

/* ── Context ───────────────────────────────────────────────────────── */

const AuthContext = createContext<AuthState | null>(null);

/* ── SSO provider allowlist ────────────────────────────────────────── */

function getSsoProviders(): string[] {
  const raw = import.meta.env.VITE_SSO_PROVIDERS;
  if (!raw || typeof raw !== 'string') return [];
  return raw
    .split(',')
    .map((s) => s.trim().toLowerCase())
    .filter(Boolean);
}

/* ── Company-email access gate (UX helpers — NEVER authorization) ─── */

/**
 * The ONLY accepted email domains for dashboard access (Google Workspace
 * company accounts), matched exactly. Enforced server-side by the allowlist
 * resolver (migration 0133 + app/api/src/lib/auth.ts ALLOWED_ACCESS_DOMAINS,
 * pinned equal by access-domain-0133-migration.test.ts); these helpers only
 * drive messaging. dexity.com is the new company domain; interviewkickstart.com
 * stays until nobody signs in with it.
 */
export const ALLOWED_EMAIL_DOMAINS: readonly string[] = Object.freeze(['interviewkickstart.com', 'dexity.com']);

/** "@interviewkickstart.com or @dexity.com" — for login and Access copy. */
export const COMPANY_EMAIL_DOMAINS_LABEL = ALLOWED_EMAIL_DOMAINS.map((d) => `@${d}`).join(' or ');

/**
 * UX-only company-email check (never authorization — the API enforces the
 * allowlist with the verified Supabase email). Mirrors the server's strict
 * ASCII trim+lower normalization for inline hints: exactly one '@' and one
 * of the exact domains in ALLOWED_EMAIL_DOMAINS.
 */
export function isCompanyEmail(raw: string): boolean {
  if (typeof raw !== 'string') return false;
  const trimmed = raw.trim();
  // Strict ASCII — unicode lookalikes are never a company account.
  if (/[^\x20-\x7E]/.test(trimmed)) return false;
  const lower = trimmed.toLowerCase();
  const angle = /^.*<([^<>]+)>$/.exec(lower);
  const email = (angle ? angle[1] : lower).trim();
  const at = email.indexOf('@');
  if (at === -1 || email.indexOf('@', at + 1) !== -1) return false;
  return ALLOWED_EMAIL_DOMAINS.includes(email.slice(at + 1));
}

/* ── Helper: get AAL from getAuthenticatorAssuranceLevel ──────────── */

async function getAalLevel(): Promise<AAL> {
  try {
    const { data, error } =
      await supabase.auth.mfa.getAuthenticatorAssuranceLevel();
    if (error || !data) return null;
    return (data.currentLevel as AAL) ?? null;
  } catch {
    return null;
  }
}

/* ── Helper: list verified TOTP factors ──────────────────────────── */

/** Stable, so the context value does not change identity on its account. */
const NO_FACTORS: MfaFactor[] = [];

/** A network call (GET /auth/v1/user). Only the retained MFA challenge may use it. */
async function getVerifiedTotpFactors(): Promise<MfaFactor[]> {
  try {
    const { data, error } = await supabase.auth.mfa.listFactors();
    if (error || !data) return [];
    return (data.totp ?? [])
      .filter((f) => f.status === 'verified')
      .map((f) => ({ id: f.id, type: 'totp' as const }));
  } catch {
    return [];
  }
}

function statusOf(error: unknown): number | undefined {
  const status = (error as { status?: unknown } | null)?.status;
  return typeof status === 'number' ? status : undefined;
}

/**
 * M039: who the session is, as the server answers it.
 *
 *   - `staff`: GET /api/me said 200 (an app role). The shared route is never asked.
 *   - `shared_viewer`: /api/me said 403, THEN GET /api/shared/me said 200.
 *   - `denied`: /api/me said 401 (the client has already fired the sign-out
 *     event, today's behaviour, and the shared route is never asked), or 403
 *     and the shared route said no (any 4xx but 408/429).
 *   - `failed`: no answer either way (a network error, a 5xx, a 408/429, or
 *     anything /api/me said that was not 200/401/403): today's "role check
 *     failed, retry" state. `staffDenied` records that /api/me itself had said
 *     403, so the staff role it once gave is not kept on the screen.
 *
 * Why a staff user cannot become a shared viewer: the web alone could not tell.
 * The server's staff check answers 403 for a real "no", but ALSO when its own
 * database read fails, so a 403 from /api/me does not prove "no app role". The
 * SERVER decides it: GET /api/shared/me answers 503 `service_unavailable` (never
 * 200) for a login that has an active staff role, which lands here as `failed`,
 * the Retry. A network error or a 5xx on either call is `failed` too. Only a 403
 * from /api/me followed by a 200 from /api/shared/me makes a shared viewer.
 */
type AccessAnswer =
  | { kind: 'staff'; me: MeResponse }
  | { kind: 'shared_viewer' }
  | { kind: 'denied' }
  | { kind: 'failed'; staffDenied: boolean };

async function resolveAccess(): Promise<AccessAnswer> {
  let meStatus: number | undefined;
  try {
    return { kind: 'staff', me: await api.getMe() };
  } catch (error) {
    meStatus = statusOf(error);
  }
  if (meStatus === 401) return { kind: 'denied' };
  if (meStatus !== 403) return { kind: 'failed', staffDenied: false };
  try {
    const shared = await api.getSharedMe();
    return shared?.principal === 'shared_viewer' ? { kind: 'shared_viewer' } : { kind: 'denied' };
  } catch (error) {
    const status = statusOf(error);
    const definitive = status !== undefined && status >= 400 && status < 500 && status !== 408 && status !== 429;
    return definitive ? { kind: 'denied' } : { kind: 'failed', staffDenied: true };
  }
}

/* ── Provider ──────────────────────────────────────────────────────── */

export function AuthProvider({ children }: { children: React.ReactNode }) {
  const [session, setSession] = useState<Session | null>(null);
  const [user, setUser] = useState<User | null>(null);
  const [aal, setAal] = useState<AAL>(null);
  const [isLoading, setIsLoading] = useState(true);
  const [role, setRole] = useState<MembershipRole | null>(null);
  const [principal, setPrincipalState] = useState<Principal | null>(null);
  const [isRoleLoading, setIsRoleLoading] = useState(false);
  const [roleCheckFailed, setRoleCheckFailed] = useState(false);
  const subscriptionRef = useRef<{ unsubscribe: () => void } | null>(null);
  /** The principal as last set, for the quiet refresh to read without a stale closure. */
  const principalRef = useRef<Principal | null>(null);
  const setPrincipal = useCallback((next: Principal | null) => {
    principalRef.current = next;
    setPrincipalState(next);
  }, []);
  /**
   * The signed-in user's id as the session says it. /api/shared/me carries no
   * id, so a shared viewer's answer is recorded against this one.
   */
  const sessionUserIdRef = useRef<string | null>(null);

  // ADR-0011: single factor. A valid session authenticates; the API enforces
  // the active allowlist entry and role on every request.
  const needsMfa = false;
  const isAuthenticated = session !== null;

  /**
   * Load the authoritative role from GET /api/me (server-held allowlist
   * role). Never trusts editable app_metadata for role UX. Failures and
   * denials set role to null (fail closed — ProtectedRoute shows a safe
   * state). `isRoleLoading` brackets the request so no data renders first.
   */
  /** User id the current `role` was resolved for (null until resolved). */
  const roleUserIdRef = useRef<string | null>(null);

  /**
   * Apply an answer behind the loading gate (sign-in, a new user, Retry, the
   * initial restore). Fail closed either way; only a real answer of no is
   * "denied", anything else keeps the Retry.
   */
  const applyGatedAnswer = useCallback(
    (answer: AccessAnswer, sessionUserId: string | null): void => {
      switch (answer.kind) {
        case 'staff':
          setRole(answer.me.role);
          setPrincipal('staff');
          roleUserIdRef.current = answer.me.userId;
          return;
        case 'shared_viewer':
          setRole(null);
          setPrincipal('shared_viewer');
          roleUserIdRef.current = sessionUserId;
          return;
        case 'denied':
          setRole(null);
          setPrincipal(null);
          roleUserIdRef.current = null;
          return;
        case 'failed':
          setRole(null);
          setPrincipal(null);
          roleUserIdRef.current = null;
          setRoleCheckFailed(true);
          return;
      }
    },
    [setPrincipal],
  );

  const refreshRole = useCallback(async (): Promise<void> => {
    setIsRoleLoading(true);
    setRoleCheckFailed(false);
    // Whoever this was resolved for before, it is re-decided now.
    setPrincipal(null);
    const sessionUserId = sessionUserIdRef.current;
    try {
      applyGatedAnswer(await resolveAccess(), sessionUserId);
    } finally {
      setIsRoleLoading(false);
    }
  }, [applyGatedAnswer, setPrincipal]);

  /**
   * Re-read the role WITHOUT raising `isRoleLoading`. Used when the session
   * is re-announced for a user whose role is already resolved (Supabase emits
   * SIGNED_IN / TOKEN_REFRESHED whenever the tab regains focus). Raising the
   * loading flag there made ProtectedRoute swap the whole page for a spinner
   * and every route refetched — the "dashboard reloads on tab switch" bug.
   * A transient failure keeps the resolved role: the API remains
   * authoritative on every request and a 401 still signs the user out.
   */
  const refreshRoleInBackground = useCallback(async (): Promise<void> => {
    const sessionUserId = sessionUserIdRef.current;
    const answer = await resolveAccess();
    switch (answer.kind) {
      case 'staff':
        setRole(answer.me.role);
        setPrincipal('staff');
        roleUserIdRef.current = answer.me.userId;
        return;
      case 'shared_viewer':
        setRole(null);
        setPrincipal('shared_viewer');
        roleUserIdRef.current = sessionUserId;
        return;
      case 'denied':
        // An explicit denial (allowlist entry revoked or deactivated → 403,
        // and no shared access either) fails closed exactly as the gated path
        // does.
        setRole(null);
        setPrincipal(null);
        roleUserIdRef.current = null;
        return;
      case 'failed':
        // Only a transport failure keeps what was resolved; the server
        // enforces every call. When /api/me itself said 403 and the shared check
        // gave no answer (a staff login gets 503 there, M039), the staff role is
        // not kept on screen: fail closed in place with the Retry, never the
        // shared-only page. A shared viewer keeps their place (403 is what
        // /api/me says to them).
        if (!answer.staffDenied || principalRef.current === 'shared_viewer') return;
        setRole(null);
        setPrincipal(null);
        roleUserIdRef.current = null;
        setRoleCheckFailed(true);
        return;
    }
  }, [setPrincipal]);

  /* ── Refresh session, AAL, and authoritative role ──────────────── */
  const refreshSession = useCallback(async () => {
    const {
      data: { session: currentSession },
    } = await supabase.auth.getSession();
    setSession(currentSession);
    setUser(currentSession?.user ?? null);
    sessionUserIdRef.current = currentSession?.user?.id ?? null;

    const level = await getAalLevel();
    setAal(level);

    if (currentSession) {
      // ADR-0011: role resolves for any valid session, not only aal2.
      await refreshRole();
    } else {
      setRole(null);
      setPrincipal(null);
    }
  }, [refreshRole, setPrincipal]);

  /* ── Sign in ──────────────────────────────────────────────────── */
  const signIn = useCallback(
    async (email: string, password: string) => {
      setIsLoading(true);
      const { error } = await supabase.auth.signInWithPassword({
        email,
        password,
      });
      if (!error) {
        await refreshSession();
      }
      setIsLoading(false);
      return { error };
    },
    [refreshSession],
  );

  /* ── SSO sign-in ──────────────────────────────────────────────── */
  const signInWithSSO = useCallback(async (provider: string, returnTo?: string) => {
    const allowed = getSsoProviders();
    if (!allowed.includes(provider.toLowerCase())) {
      throw new Error('SSO provider is not configured or not allowed.');
    }
    // The IdP round trip is a FULL-PAGE navigation, so router state is lost.
    // Ask the provider to come back on the deep link itself, re-validating the
    // path here against the same exact allowlist that guards every other
    // return-to — `sanitizeReturnTo` stays the single trust boundary, so no
    // caller can widen this into an open redirect. If the deployment has not
    // registered the path in Supabase's allowed redirect URLs, Supabase falls
    // back to the site URL and the parked sessionStorage copy takes over.
    const safeReturnTo = sanitizeReturnTo(returnTo);
    const { error } = await supabase.auth.signInWithOAuth({
      provider: provider as any,
      options: { redirectTo: `${window.location.origin}${safeReturnTo ?? ''}` },
    });
    if (error) throw error;
  }, []);

  /* ── Logout ───────────────────────────────────────────────────── */
  const signOut = useCallback(async () => {
    // Unsubscribe Realtime subscriptions before clearing session.
    if (subscriptionRef.current) {
      subscriptionRef.current.unsubscribe();
      subscriptionRef.current = null;
    }

    // Clear app state: reset all state fields.
    setSession(null);
    setUser(null);
    setAal(null);
    setRole(null);
    setPrincipal(null);
    sessionUserIdRef.current = null;
    setIsLoading(false);

    await supabase.auth.signOut();
  }, [setPrincipal]);

  /* ── TOTP enrollment ──────────────────────────────────────────── */
  const enrollMfa = useCallback(async () => {
    try {
      const { data, error } = await supabase.auth.mfa.enroll({
        factorType: 'totp',
      });
      if (error) return { error };
      return {
        error: null,
        factor: { id: data.id, type: 'totp' as const },
        totpUri: data.totp?.uri ?? data.totp?.qr_code,
        secret: data.totp?.secret,
      };
    } catch (e) {
      return { error: e as AuthError };
    }
  }, []);

  /* ── TOTP challenge & verify ──────────────────────────────────── */
  const challengeMfa = useCallback(
    async (code: string) => {
      try {
        // List factors to get verified TOTP factor ID
        const verifiedFactors = await getVerifiedTotpFactors();
        if (verifiedFactors.length === 0) {
          // No verified factor — try challengeAndVerify on any TOTP factor
          const { data: listData } = await supabase.auth.mfa.listFactors();
          const allTotp = (listData?.all ?? []).filter(
            (f) => f.factor_type === 'totp',
          );
          if (allTotp.length === 0) {
            return {
              error: new Error('No TOTP factor found. Enroll first.') as AuthError,
              verified: false,
            };
          }
          // Use challengeAndVerify for the first unverified TOTP factor
          // (enrollment verification flow)
          const { error: verifyError } =
            await supabase.auth.mfa.challengeAndVerify({
              factorId: allTotp[0].id,
              code,
            });
          if (verifyError) {
            return { error: verifyError, verified: false };
          }
          await refreshSession();
          return { error: null, verified: true };
        }

        // Use challengeAndVerify on a verified factor
        const { error: verifyError } =
          await supabase.auth.mfa.challengeAndVerify({
            factorId: verifiedFactors[0].id,
            code,
          });
        if (verifyError) {
          return { error: verifyError, verified: false };
        }

        // Refresh session to get updated AAL
        await refreshSession();
        return { error: null, verified: true };
      } catch (e) {
        return { error: e as AuthError, verified: false };
      }
    },
    [refreshSession],
  );

  /* ── Handle 401 unauthorized event ────────────────────────────── */
  useEffect(() => {
    const handler = () => {
      signOut();
    };
    window.addEventListener(AUTH_UNAUTHORIZED_EVENT, handler);
    return () => window.removeEventListener(AUTH_UNAUTHORIZED_EVENT, handler);
  }, [signOut]);

  /* ── Initial session restoration ──────────────────────────────── */
  useEffect(() => {
    let cancelled = false;

    (async () => {
      const {
        data: { session: initialSession },
      } = await supabase.auth.getSession();
      if (cancelled) return;
      setSession(initialSession);
      setUser(initialSession?.user ?? null);
      const sessionUserId = initialSession?.user?.id ?? null;
      sessionUserIdRef.current = sessionUserId;

      if (initialSession) {
        const level = await getAalLevel();
        if (!cancelled) setAal(level);

        // ADR-0011: role resolves for any valid session, not only aal2.
        if (!cancelled) setIsRoleLoading(true);
        try {
          const answer = await resolveAccess();
          if (!cancelled) applyGatedAnswer(answer, sessionUserId);
        } finally {
          if (!cancelled) setIsRoleLoading(false);
        }
      }

      if (!cancelled) setIsLoading(false);
    })();

    return () => {
      cancelled = true;
    };
  }, [applyGatedAnswer]);

  /* ── Listen for auth state changes ────────────────────────────── */
  useEffect(() => {
    const {
      data: { subscription },
    } = supabase.auth.onAuthStateChange((_event, currentSession) => {
      setSession(currentSession);
      setUser(currentSession?.user ?? null);
      sessionUserIdRef.current = currentSession?.user?.id ?? null;

      // A refreshed token or the initial replay carries no new authorization
      // facts: the role lives on the server allowlist, not in the JWT, and
      // the initial restoration effect already resolves it. Nothing else to
      // do — in particular no loading flag, so the mounted page stays put.
      if (_event === 'TOKEN_REFRESHED' || _event === 'INITIAL_SESSION') {
        return;
      }

      if (_event === 'SIGNED_OUT') {
        setAal(null);
        setRole(null);
        setPrincipal(null);
        roleUserIdRef.current = null;
        setIsRoleLoading(false);
        if (subscriptionRef.current) {
          subscriptionRef.current.unsubscribe();
          subscriptionRef.current = null;
        }
        return;
      }

      // For SIGNED_IN, USER_UPDATED — refresh AAL and the role.
      if (currentSession) {
        // AAL tracked for observability only (ADR-0011).
        getAalLevel().then((level) => {
          setAal(level);
        });
        // Same user, role already resolved (tab focus re-announces the
        // session as SIGNED_IN): refresh quietly. New or different user:
        // resolve with the loading gate so nothing renders before the role
        // (refreshRole resets the principal first).
        if (roleUserIdRef.current != null && roleUserIdRef.current === currentSession.user.id) {
          refreshRoleInBackground();
        } else {
          refreshRole();
        }
      } else {
        setRole(null);
        setPrincipal(null);
        setIsRoleLoading(false);
      }
    });

    return () => {
      subscription.unsubscribe();
    };
  }, [refreshRole, refreshRoleInBackground, setPrincipal]);

  /* ── Memoised context value ───────────────────────────────────── */
  const value = useMemo<AuthState>(
    () => ({
      session,
      user,
      aal,
      isLoading,
      needsMfa,
      isAuthenticated,
      factors: NO_FACTORS,
      role,
      principal,
      isRoleLoading,
      roleCheckFailed,
      retryRoleCheck: refreshRole,
      signIn,
      signOut,
      signInWithSSO,
      enrollMfa,
      challengeMfa,
      refreshSession,
    }),
    [
      session,
      user,
      aal,
      isLoading,
      needsMfa,
      isAuthenticated,
      role,
      principal,
      isRoleLoading,
      roleCheckFailed,
      refreshRole,
      signIn,
      signOut,
      signInWithSSO,
      enrollMfa,
      challengeMfa,
      refreshSession,
    ],
  );

  return <AuthContext.Provider value={value}>{children}</AuthContext.Provider>;
}

/* ── Hook ──────────────────────────────────────────────────────────── */

export function useAuth(): AuthState {
  const ctx = useContext(AuthContext);
  if (!ctx) {
    throw new Error('useAuth must be used within an AuthProvider');
  }
  return ctx;
}

/* ── SSO provider allowlist (exported for tests) ──────────────────── */

export { getSsoProviders };
