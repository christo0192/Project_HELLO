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
import { QueryClientProvider } from '@tanstack/react-query';
import type { QueryClient } from '@tanstack/react-query';
import { supabase } from './supabase';
import { api } from '../api';
import { AUTH_UNAUTHORIZED_EVENT } from './api-client';
import { sanitizeReturnTo } from './return-to';
import type { MeResponse } from '../types';
import { dropQueryCache } from './query/client';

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
   * M039: from GET /api/me's `principal` (`shared_viewer`, or `staff` when it
   * says so or says nothing); null otherwise (unresolved, denied, or the check
   * failed). Reset on sign-out and on a change of user. A shared viewer's
   * `role` is always null here, whatever the server's `role` field says.
   */
  principal: Principal | null;
  /**
   * M045 S8: the GET /api/me answer that set `role` and `principal`, as the server sent it, so a page
   * reads who is asking (user id, role, `legacyBrowserScreeningEnabled`) from here instead of asking
   * /api/me again. Null exactly when `role` and `principal` are both null for want of an answer
   * (unresolved, denied, the check failed, signed out). A shared viewer's answer is kept as sent
   * (`role: 'viewer'`), while `role` above stays null for them. The object keeps its identity across a
   * quiet re-check that answers the same, so a page effect keyed on it does not run again.
   */
  me: MeResponse | null;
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

/** Whether two /api/me answers say the same thing in every field a page reads. */
function sameMe(a: MeResponse, b: MeResponse): boolean {
  return (
    a.userId === b.userId &&
    a.email === b.email &&
    a.role === b.role &&
    a.active === b.active &&
    a.legacyBrowserScreeningEnabled === b.legacyBrowserScreeningEnabled &&
    a.principal === b.principal &&
    // M045 S11: the server list switch, authoritative at each read (it can turn off again).
    a.serverCandidateList === b.serverCandidateList &&
    // M047: the Ask Hiku switch, authoritative at each read.
    a.hiku === b.hiku &&
    // Whether the server runs R1 interviews: the sidebar's item follows it.
    a.r1 === b.r1
  );
}

function statusOf(error: unknown): number | undefined {
  const status = (error as { status?: unknown } | null)?.status;
  return typeof status === 'number' ? status : undefined;
}

/**
 * M039: who the session is, as the server answers it, from ONE call: GET /api/me.
 *
 *   - `staff`: 200 with `principal: 'staff'`, or no `principal` (an older API).
 *   - `shared_viewer`: 200 with `principal: 'shared_viewer'`. The server decides
 *     it (organisation Google account, no app role); the web never guesses.
 *   - `denied`: 401 or 403, the server's own answer of no (today's blocked state).
 *   - `failed`: no answer (a network error, a 5xx, anything else): the Retry.
 */
type AccessAnswer =
  | { kind: 'staff'; me: MeResponse }
  | { kind: 'shared_viewer'; me: MeResponse }
  | { kind: 'denied' }
  | { kind: 'failed' };

async function resolveAccess(): Promise<AccessAnswer> {
  try {
    const me = await api.getMe();
    return me?.principal === 'shared_viewer' ? { kind: 'shared_viewer', me } : { kind: 'staff', me };
  } catch (error) {
    const status = statusOf(error);
    return status === 401 || status === 403 ? { kind: 'denied' } : { kind: 'failed' };
  }
}

/** How long an open question is shared before the next asker sends its own. */
export const SHARE_QUESTION_MS = 10_000;

/* ── Provider ──────────────────────────────────────────────────────── */

export function AuthProvider({
  children,
  queryClient,
  onSession,
}: {
  children: React.ReactNode;
  /** Called once when the page opens with a session, before the server has said who the person is (lib/first-page.ts). */
  onSession?: () => void;
  /**
   * M045 S14: the tab's data cache (lib/query/client.ts), provided to everything below. It is cancelled
   * and cleared BEFORE sign-out, and whenever the session's user is not the one it was filled for (design
   * 4f), so nobody ever reads another person's cached answer. Absent (a test, an embedded host): no cache.
   */
  queryClient?: QueryClient;
}) {
  const [session, setSession] = useState<Session | null>(null);
  const [user, setUser] = useState<User | null>(null);
  const [aal, setAal] = useState<AAL>(null);
  const [isLoading, setIsLoading] = useState(true);
  const [role, setRole] = useState<MembershipRole | null>(null);
  const [principal, setPrincipalState] = useState<Principal | null>(null);
  const [me, setMeState] = useState<MeResponse | null>(null);
  /** Keeps the held answer when a new one says the same, so its identity only changes with its content. */
  const setMe = useCallback((next: MeResponse | null) => {
    setMeState((current) => (current !== null && next !== null && sameMe(current, next) ? current : next));
  }, []);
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
   * The signed-in user's id as the session says it: a shared viewer's answer is
   * recorded against it when /api/me carries no id.
   */
  const sessionUserIdRef = useRef<string | null>(null);
  /**
   * M045 S14: the user the data cache holds answers for (undefined until the first session is known).
   * A different user (or none) drops the cache before anything renders for them.
   */
  const cacheUserIdRef = useRef<string | null | undefined>(undefined);
  const bindCacheUser = useCallback(
    (userId: string | null) => {
      if (queryClient && cacheUserIdRef.current !== undefined && cacheUserIdRef.current !== userId) {
        dropQueryCache(queryClient);
      }
      cacheUserIdRef.current = userId;
    },
    [queryClient],
  );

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
  /**
   * The question to the server that is still open, and the sign-in it was asked for. The sign-in library announces
   * a return from Google while the restored session is already asking: both wait for the one answer. Only a young
   * question is shared, so that one that hangs does not hold back the next.
   */
  const openQuestionRef = useRef<{ number: number; signIn: string; since: number; answer: Promise<AccessAnswer> } | null>(null);
  const questionsRef = useRef(0);
  /** The newest question the server has decided. */
  const decidedRef = useRef(0);
  /** Raised by every sign-out: the same person signing in again is a new sign-in. */
  const signOutsRef = useRef(0);
  const currentSignIn = useCallback(() => `${signOutsRef.current}:${sessionUserIdRef.current ?? ''}`, []);
  /**
   * The answer, or null when there is nothing to apply: the sign-in it was asked for is over, so it is about
   * somebody else, or the server has decided a newer question already.
   */
  const askAccess = useCallback(async (): Promise<AccessAnswer | null> => {
    const signIn = currentSignIn();
    let question = openQuestionRef.current;
    if (question === null || question.signIn !== signIn || Date.now() - question.since > SHARE_QUESTION_MS) {
      question = { number: (questionsRef.current += 1), signIn, since: Date.now(), answer: resolveAccess() };
      openQuestionRef.current = question;
    }
    const answer = await question.answer;
    if (openQuestionRef.current === question) openQuestionRef.current = null;
    if (currentSignIn() !== signIn || question.number < decidedRef.current) return null;
    if (answer.kind !== 'failed') decidedRef.current = question.number;
    return answer;
  }, [currentSignIn]);

  /** User id the current `role` was resolved for (null until resolved). */
  const roleUserIdRef = useRef<string | null>(null);

  /**
   * Apply an answer behind the loading gate (sign-in, a new user, Retry, the
   * initial restore). Fail closed either way; only a real answer of no is
   * "denied", anything else keeps the Retry.
   */
  const applyGatedAnswer = useCallback(
    (answer: AccessAnswer, sessionUserId: string | null): void => {
      setRoleCheckFailed(answer.kind === 'failed');
      switch (answer.kind) {
        case 'staff':
          setRole(answer.me.role);
          setPrincipal('staff');
          setMe(answer.me);
          roleUserIdRef.current = answer.me.userId;
          return;
        case 'shared_viewer':
          // Never an app role on the client, whatever `role` the server sends with it.
          setRole(null);
          setPrincipal('shared_viewer');
          setMe(answer.me);
          roleUserIdRef.current = answer.me.userId || sessionUserId;
          return;
        case 'denied':
          // M045 S14: no answer held under this person's prefix may reappear if they are let in
          // again within the cache's memory window.
          if (queryClient) dropQueryCache(queryClient);
          setRole(null);
          setPrincipal(null);
          setMe(null);
          roleUserIdRef.current = null;
          return;
        case 'failed':
          setRole(null);
          setPrincipal(null);
          setMe(null);
          roleUserIdRef.current = null;
          return;
      }
    },
    [setPrincipal, setMe, queryClient],
  );

  const refreshRole = useCallback(async (): Promise<void> => {
    setIsRoleLoading(true);
    setRoleCheckFailed(false);
    // Whoever this was resolved for before, it is re-decided now. No quiet re-check until then: it would not
    // open the gate again.
    setPrincipal(null);
    roleUserIdRef.current = null;
    const sessionUserId = sessionUserIdRef.current;
    const answer = await askAccess();
    // Null: a newer sign-in or question owns the gate, or has opened it already.
    if (answer === null) return;
    // No answer, but an older question has let this person in since: their page stays.
    if (answer.kind === 'failed' && roleUserIdRef.current !== null) return;
    applyGatedAnswer(answer, sessionUserId);
    setIsRoleLoading(false);
  }, [applyGatedAnswer, askAccess, setPrincipal]);

  /**
   * Re-read the role WITHOUT raising `isRoleLoading`. Used when the session
   * is re-announced for a user whose role is already resolved (Supabase emits
   * SIGNED_IN / TOKEN_REFRESHED whenever the tab regains focus). Raising the
   * loading flag there made ProtectedRoute swap the whole page for a spinner
   * and every route refetched — the "dashboard reloads on tab switch" bug.
   * A transient failure keeps the resolved role: the API remains
   * authoritative on every request and a 401 still signs the user out.
   *
   * An answer that lands after the session has moved to another user is
   * dropped: a quiet re-check for user A that arrives after a gated check for
   * user B began (or ended) must never put A's role or answer back.
   */
  const refreshRoleInBackground = useCallback(async (): Promise<void> => {
    const sessionUserId = sessionUserIdRef.current;
    const answer = await askAccess();
    if (answer === null) return;
    // The server has decided about the person who is signed in now, so the gate need not wait for a newer question.
    if (answer.kind !== 'failed') setIsRoleLoading(false);
    switch (answer.kind) {
      case 'staff':
        setRole(answer.me.role);
        setPrincipal('staff');
        setMe(answer.me);
        roleUserIdRef.current = answer.me.userId;
        return;
      case 'shared_viewer':
        setRole(null);
        setPrincipal('shared_viewer');
        setMe(answer.me);
        roleUserIdRef.current = answer.me.userId || sessionUserId;
        return;
      case 'denied':
        // An explicit denial (allowlist entry revoked or deactivated, or shared
        // access switched off → 403) fails closed exactly as the gated path does,
        // and drops the data cache (M045 S14) as it does.
        if (queryClient) dropQueryCache(queryClient);
        setRole(null);
        setPrincipal(null);
        setMe(null);
        roleUserIdRef.current = null;
        return;
      case 'failed':
        // Only a transport failure keeps what was resolved; the server
        // enforces every call.
        return;
    }
  }, [askAccess, setPrincipal, setMe, queryClient]);

  /* ── Refresh session, AAL, and authoritative role ──────────────── */
  const refreshSession = useCallback(async () => {
    const {
      data: { session: currentSession },
    } = await supabase.auth.getSession();
    setSession(currentSession);
    setUser(currentSession?.user ?? null);
    sessionUserIdRef.current = currentSession?.user?.id ?? null;
    bindCacheUser(sessionUserIdRef.current);

    const level = await getAalLevel();
    setAal(level);

    if (currentSession) {
      // ADR-0011: role resolves for any valid session, not only aal2.
      await refreshRole();
    } else {
      setRole(null);
      setPrincipal(null);
      setMe(null);
    }
  }, [refreshRole, setPrincipal, setMe, bindCacheUser]);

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
    // M045 S14: the data cache goes first, before anything else changes: every read in flight is
    // cancelled and every cached answer forgotten, so nothing of this person's outlives the sign-out.
    if (queryClient) dropQueryCache(queryClient);
    cacheUserIdRef.current = null;
    // An answer asked for with the old sign-in neither serves the next one nor is applied to it.
    signOutsRef.current += 1;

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
    setMe(null);
    sessionUserIdRef.current = null;
    setIsLoading(false);
    setIsRoleLoading(false);

    await supabase.auth.signOut();
  }, [setPrincipal, setMe, queryClient]);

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
      bindCacheUser(sessionUserId);

      if (initialSession) {
        onSession?.();
        const level = await getAalLevel();
        if (!cancelled) setAal(level);

        // ADR-0011: role resolves for any valid session, not only aal2. The session is known here; the gate stays
        // shut by the role's own flag, which the answer to a later question may open when this one hangs.
        if (!cancelled) {
          setIsRoleLoading(true);
          setIsLoading(false);
        }
        const answer = await askAccess();
        if (!cancelled && answer !== null) {
          applyGatedAnswer(answer, sessionUserId);
          setIsRoleLoading(false);
        }
      }

      if (!cancelled) setIsLoading(false);
    })();

    return () => {
      cancelled = true;
    };
  }, [applyGatedAnswer, askAccess, bindCacheUser, onSession]);

  /* ── Listen for auth state changes ────────────────────────────── */
  useEffect(() => {
    const {
      data: { subscription },
    } = supabase.auth.onAuthStateChange((_event, currentSession) => {
      // M045 S14: another user (or none) drops the data cache here, before React renders anything for them.
      bindCacheUser(currentSession?.user?.id ?? null);
      setSession(currentSession);
      setUser(currentSession?.user ?? null);
      sessionUserIdRef.current = currentSession?.user?.id ?? null;

      // The initial replay carries nothing new: the initial restoration effect
      // already resolves the role. Nothing else to do, and no loading flag.
      if (_event === 'INITIAL_SESSION') {
        return;
      }
      // A refreshed token (about once an hour: the JWT lives 3600 s) is a good
      // moment to re-read the role quietly, so a role changed on the server is
      // picked up then as well as on tab focus (M045 S8). Never gated, and only
      // for the user whose role is already resolved: pages stay put, and the
      // first resolution stays with the restoration effect above.
      if (_event === 'TOKEN_REFRESHED') {
        if (currentSession && roleUserIdRef.current != null && roleUserIdRef.current === currentSession.user.id) {
          void refreshRoleInBackground();
        }
        return;
      }

      if (_event === 'SIGNED_OUT') {
        signOutsRef.current += 1;
        setAal(null);
        setRole(null);
        setPrincipal(null);
        setMe(null);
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
        setMe(null);
        setIsRoleLoading(false);
      }
    });

    return () => {
      subscription.unsubscribe();
    };
  }, [refreshRole, refreshRoleInBackground, setPrincipal, setMe, bindCacheUser]);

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
      me,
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
      me,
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

  return (
    <AuthContext.Provider value={value}>
      {queryClient ? <QueryClientProvider client={queryClient}>{children}</QueryClientProvider> : children}
    </AuthContext.Provider>
  );
}

/* ── Hook ──────────────────────────────────────────────────────────── */

export function useAuth(): AuthState {
  const ctx = useContext(AuthContext);
  if (!ctx) {
    throw new Error('useAuth must be used within an AuthProvider');
  }
  return ctx;
}

/**
 * M039: true when the session is a shared viewer (no app role, read-only, the
 * candidate page and the R1 review only). Safe outside an AuthProvider (a
 * component rendered on its own in a test): there it is false, staff behaviour.
 */
export function useIsSharedViewer(): boolean {
  return useContext(AuthContext)?.principal === 'shared_viewer';
}

/**
 * 0171: the signed-in person's user id, so a review mark can say "you". Null when unknown, and safe
 * outside an AuthProvider, as `useIsSharedViewer` is.
 */
export function useAuthUserId(): string | null {
  return useContext(AuthContext)?.user?.id ?? null;
}

/**
 * M044 S01: the signed-in person's role (GET /api/me), so a page can offer an admin-only control. Null
 * when unknown, and safe outside an AuthProvider, as `useAuthUserId` is. The API decides; this only
 * hides a control a non-admin would be refused.
 */
export function useAuthRole(): MembershipRole | null {
  return useContext(AuthContext)?.role ?? null;
}

/**
 * M045 S8: the GET /api/me answer the provider already holds (see `AuthState.me`), so no page asks
 * /api/me again. Null when unknown, and safe outside an AuthProvider, as `useAuthRole` is. Inside a
 * `ProtectedRoute` it is never null: the route renders nothing until the answer is in.
 */
export function useAuthMe(): MeResponse | null {
  return useContext(AuthContext)?.me ?? null;
}

/* ── SSO provider allowlist (exported for tests) ──────────────────── */

export { getSsoProviders };
