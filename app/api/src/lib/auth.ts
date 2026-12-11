/**
 * SEC-01 / SEC-02: Bearer token authentication via Supabase Auth.
 *
 * Extracts a Bearer token from the Authorization header, verifies it
 * through Supabase Auth's getUser() API (never merely decodes), and
 * enforces a verified email, an ACTIVE server-held allowlist entry and
 * the role held there.
 *
 * ── Authorization model (ADR-0011) ───────────────────────────────────
 * Single factor: NO MFA/AAL2 requirement. Access requires all of:
 *   1. a valid Supabase session (verified via getUser, never decoded);
 *   2. a Supabase-verified email (email_confirmed_at set);
 *   3. an ACTIVE entry in screening_v2.email_allowlist, resolved on
 *      EVERY request (so disabling an entry revokes access immediately,
 *      even with a valid unexpired JWT and a stale membership row);
 *   4. the role from that server-held entry.
 * Never from client claims, app_metadata/user_metadata, the OAuth `hd`
 * hint, or email domain alone — an exact-domain match with no active
 * allowlist entry is DENIED.
 *
 * AAL is still derived ONLY from the validated JWT's top-level `aal`
 * claim via a strict bounded payload parse — never from app_metadata or
 * user_metadata — but it is carried for observability only and is NOT an
 * authorization input.
 *
 * Distinguishes:
 *   401 — malformed/missing/duplicated/oversized Authorization header,
 *         invalid or expired token, token revoked, user not found.
 *   403 — no active allowlist entry, membership inactive, or role
 *         insufficient. Uniform generic message; never enumerates.
 *
 * No cookie/CSRF; Bearer transport only.
 *
 * DEPENDENCY INJECTION: verifyToken() accepts an optional deps object.
 * The middleware wrapper in createApp() threads CreateAppOptions.authDeps
 * through so tests never call a live Supabase provider.
 *
 * ── M045 S7: the local sign-in check (switch AUTH_VERIFY_MODE, default remote) ──
 * `remote` (the default) is the path above, unchanged. `local` (resolveFullAuthLocal below) is used
 * by the global requireAuth only: the token is verified locally on EVERY request (lib/jwt-verify.ts);
 * then a cached complete result (lib/auth-cache.ts, AUTH_CACHE_TTL_MS, default 0 = off) or the
 * read-only `staff_access_check` RPC (0182) answers. That RPC answers `ok` only in the state where
 * resolve_allowlist_access would answer ok AND change nothing, with the user and the token's session
 * live; every other state, a key-set outage and any doubt run TODAY'S exact remote path for that
 * request (getUser, resolve_allowlist_access, the shared-viewer check on deny).
 */

import type { NextFunction, Request, Response } from 'express';
import type { SupabaseClient } from '@supabase/supabase-js';
import { createSupabaseJwtVerifier, type FallbackReason, type LocalTokenVerify, type VerifiedClaims } from './jwt-verify.js';
import { StaffAuthCache, type StaffAuthTicket } from './auth-cache.js';

// ── Module-level state (set once at app creation) ────────────────────

let _supabaseClient: SupabaseClient | null = null;

/**
 * Inject the Supabase client used for token verification.
 * Must be called once during app creation before any auth middleware runs.
 */
export function setAuthSupabaseClient(client: SupabaseClient): void {
  _supabaseClient = client;
}

function getClient(): SupabaseClient {
  if (!_supabaseClient) {
    throw new Error(
      'auth: Supabase client not configured. Call setAuthSupabaseClient() in createApp().',
    );
  }
  return _supabaseClient;
}

// ── Types ────────────────────────────────────────────────────────────

export interface AuthUser {
  /** Supabase Auth user ID (sub claim). */
  id: string;
  /** Email from the JWT (may be null for SSO/phone users). */
  email: string | null;
  /** AAL (Authentication Assurance Level): 'aal1' or 'aal2'. */
  aal: string;
  /** Whether the user's membership is active. */
  active: boolean;
  /** User role within the HR application. */
  appRole: 'admin' | 'interviewer' | 'viewer';
  /** Organization scope (admin within one org). Null for viewers. */
  orgId: string | null;
  /**
   * Whether the email is CONFIRMED/verified by Supabase Auth
   * (email_confirmed_at is set). Access gate input — never trust OAuth hd.
   * Optional so injected test users that predate the gate keep compiling;
   * the live access resolver treats missing/undefined as UNVERIFIED
   * (fail closed).
   */
  emailVerified?: boolean;
  /**
   * M039: a SHARED VIEWER (an organisation Google sign-in with no app role), set only by the global
   * `requireAuth` when it was built with a `sharedCheck` (app.ts). Such a principal always carries
   * `appRole: 'viewer'` and may call only the exact GET routes of lib/shared-viewer-routes.ts (the
   * choke point mounted right after the global auth). Never set by any other caller.
   */
  shared?: boolean;
}

/**
 * M039: decides whether a verified login the allowlist DENIED is a shared viewer. Built by
 * lib/shared-viewer.ts (`createSharedPrincipalCheck`). Must never reject: false on any doubt.
 */
export type SharedPrincipalCheck = (token: string, user: AuthUser) => Promise<boolean>;

/**
 * Result of token verification.
 */
export type AuthResult =
  | { ok: true; user: AuthUser }
  | { ok: false; status: 401; message: string }
  | { ok: false; status: 403; message: string };

/**
 * Result of the per-request access resolution (allowlist + domain gate).
 * A non-ok result maps to a uniform generic 403 — identical for wrong
 * domain, not-allowlisted, inactive, disabled, and relink denials.
 */
export type AccessResolution =
  | { ok: true; role: 'admin' | 'interviewer' | 'viewer'; active: boolean }
  | { ok: false; status: 403 };

/**
 * Access resolver signature — injectable test seam. Called by the auth
 * middleware on EVERY request (live default: resolve_allowlist_access RPC).
 */
export type AccessResolver = (
  userId: string,
  email: string,
  emailVerified: boolean,
) => Promise<AccessResolution>;

/**
 * Verifier function signature — injectable test seam.
 */
export type TokenVerifier = (token: string) => Promise<{
  data: { user: Record<string, unknown> | null };
  error: { message: string } | null;
}>;

export type MembershipResolver = (userId: string) => Promise<{
  role: 'admin' | 'interviewer' | 'viewer';
  active: boolean;
} | null>;

// ── Access gate: normalized company email allowlist ─────────────────────

/**
 * The ONLY accepted email domains (Google Workspace company accounts),
 * matched exactly. dexity.com was added for the company domain switch
 * (migration 0133); interviewkickstart.com stays until nobody signs in with
 * it, then a follow-up drops it here, in the web helper and in 0133's
 * `is_access_email_domain` + CHECK. Keep all three in step.
 */
export const ALLOWED_ACCESS_DOMAINS: readonly string[] = Object.freeze([
  'interviewkickstart.com',
  'dexity.com',
]);

/**
 * Normalize a Supabase-verified email for the access gate.
 *
 * Strict ASCII trim + lower normalization:
 *   - rejects any non-ASCII (printable-range) character (unicode tricks);
 *   - trims whitespace and lowercases;
 *   - strips a "Display Name <email>" wrapper;
 *   - requires EXACTLY ONE '@';
 *   - requires a valid local part and dotted domain;
 *   - requires one of the EXACT domains in ALLOWED_ACCESS_DOMAINS (no
 *     subdomains, no suffix tricks — e.g. a@dexity.com.evil.test fails).
 *
 * Returns null when the email cannot be safely normalized — the caller
 * must treat that as a 403 (uniform generic denial). OAuth `hd` is NEVER
 * consulted: only the Supabase-verified user email is authoritative.
 */
export function normalizeEmailForAccess(raw: string): string | null {
  if (typeof raw !== 'string') return null;
  const trimmed = raw.trim();
  // Strict ASCII: reject any character outside printable ASCII.
  if (/[^\x20-\x7E]/.test(trimmed)) return null;
  const lower = trimmed.toLowerCase();
  // Strip a "Display Name <email>" wrapper, if any (strict: must end in '>').
  const angle = /^.*<([^<>]+)>$/.exec(lower);
  const email = (angle ? angle[1] : lower).trim();
  // Exactly one '@'.
  const atIndex = email.indexOf('@');
  if (atIndex === -1 || email.indexOf('@', atIndex + 1) !== -1) return null;
  const local = email.slice(0, atIndex);
  const domain = email.slice(atIndex + 1);
  if (!/^[a-z0-9._%+\-]+$/.test(local)) return null;
  if (!/^[a-z0-9.\-]+\.[a-z]{2,}$/.test(domain)) return null;
  if (!ALLOWED_ACCESS_DOMAINS.includes(domain)) return null;
  return `${local}@${domain}`;
}

/**
 * Default live access resolver: normalizes the verified Supabase email,
 * enforces an exact company domain, then calls the atomic
 * resolve_allowlist_access SECURITY DEFINER RPC (fixed search_path,
 * service-role-only). The RPC locks the allowlist entry, rejects
 * missing/inactive/domain-mismatch/relink, links on first login, and
 * creates/updates recruiter_memberships from the SERVER-HELD allowlist
 * role. A disabled entry denies even with a valid old JWT / stale
 * membership. Every failure path returns the same generic 403.
 */
export async function defaultAccessResolver(
  userId: string,
  email: string,
  emailVerified: boolean,
): Promise<AccessResolution> {
  // Verified Supabase email required (email_confirmed_at set).
  if (!emailVerified) return { ok: false, status: 403 };
  const normalized = normalizeEmailForAccess(email);
  if (!normalized) return { ok: false, status: 403 };
  try {
    const { data, error } = await getClient().rpc('resolve_allowlist_access', {
      p_user_id: userId,
      p_email: email,
    });
    if (error || !data) return { ok: false, status: 403 };
    const record = data as { status?: string; role?: string; active?: boolean };
    if (record.status !== 'ok') return { ok: false, status: 403 };
    const role = record.role;
    if (!role || !['admin', 'interviewer', 'viewer'].includes(role)) {
      return { ok: false, status: 403 };
    }
    return {
      ok: true,
      role: role as 'admin' | 'interviewer' | 'viewer',
      active: record.active === true,
    };
  } catch {
    return { ok: false, status: 403 };
  }
}

// ── M045 S7: the read-only staff access check (local mode only) ─────────

/**
 * The answer of `staff_access_check` (0182). `ok` only when today's path would grant exactly this
 * role and change nothing; `slow` sends the request down today's exact remote path.
 */
export type StaffAccessDecision =
  | { readonly status: 'ok'; readonly role: 'admin' | 'interviewer' | 'viewer'; readonly orgId: unknown }
  | { readonly status: 'slow' };

/**
 * Injectable seam for the read-only check (live: the 0182 RPC through the service-role client).
 * `signal` aborts when the caller stops waiting (STAFF_CHECK_TIMEOUT_MS).
 */
export type StaffAccessCheck = (userId: string, sessionId: string, email: string, signal?: AbortSignal) => Promise<StaffAccessDecision>;

const SLOW: StaffAccessDecision = Object.freeze({ status: 'slow' });

/**
 * How long a request waits for `staff_access_check` before it takes today's remote path instead
 * (ms). The check is one indexed read; anything near this bound means the database is struggling,
 * and the remote path decides as today.
 */
export const STAFF_CHECK_TIMEOUT_MS = 1_500;

let missingCheckWarned = false;

/**
 * The live check: RPC `staff_access_check(p_user_id, p_session_id, p_email)`. An error, a throw, or
 * any answer other than a well-formed `ok` (status 'ok', a known role, `active` exactly true) is
 * `slow`. Never rejects. When PostgREST says the function does not exist (PGRST202: migration 0182
 * not applied), one warning per process says so: every request is then on the remote path.
 */
export function createDefaultStaffAccessCheck(): StaffAccessCheck {
  return async (userId, sessionId, email, signal) => {
    try {
      const query = getClient().rpc('staff_access_check', {
        p_user_id: userId,
        p_session_id: sessionId,
        p_email: email,
      }) as unknown as PromiseLike<{ data: unknown; error: { code?: unknown } | null }> & { abortSignal?: (s: AbortSignal) => unknown };
      const pending = (signal && typeof query.abortSignal === 'function'
        ? query.abortSignal(signal)
        : query) as PromiseLike<{ data: unknown; error: { code?: unknown } | null }>;
      const { data, error } = await pending;
      if (error && error.code === 'PGRST202' && !missingCheckWarned) {
        missingCheckWarned = true;
        console.warn('[auth] staff_access_check is missing (migration 0182 not applied): every sign-in check takes the remote path');
      }
      if (error || !data || typeof data !== 'object' || Array.isArray(data)) return SLOW;
      const record = data as { status?: unknown; role?: unknown; active?: unknown; org_id?: unknown };
      if (record.status !== 'ok' || record.active !== true) return SLOW;
      const role = record.role;
      if (role !== 'admin' && role !== 'interviewer' && role !== 'viewer') return SLOW;
      return { status: 'ok', role, orgId: record.org_id ?? null };
    } catch {
      return SLOW;
    }
  };
}

/**
 * Everything the local path needs. Built from the environment by createLiveLocalAuthPath (app.ts),
 * or injected by tests (CreateAppOptions.authLocal).
 */
export interface LocalAuthPath {
  readonly verify: LocalTokenVerify;
  readonly staffCheck: StaffAccessCheck;
  /** Null, or a cache with TTL 0, when AUTH_CACHE_TTL_MS is off. */
  readonly cache: StaffAuthCache | null;
  /** Test seam; production uses STAFF_CHECK_TIMEOUT_MS. */
  readonly staffCheckTimeoutMs?: number;
  /** Test seam; production uses the process-wide fallbackLog. */
  readonly fallbackLog?: FallbackLog;
}

/**
 * Why a request in local mode took today's remote path (fixed words only): the verifier's reasons
 * (lib/jwt-verify.ts FallbackReason), plus
 *   no_email       the token carries no company email the fast check can use
 *   check_slow     staff_access_check answered `slow` (first login, a change pending, a shared viewer,
 *                  a signed-out session, every denial: expected, and counted so a rate can be seen)
 *   check_error    the check failed or answered something malformed
 *   check_timeout  the check took longer than STAFF_CHECK_TIMEOUT_MS
 */
export type AuthFallbackReason = FallbackReason | 'no_email' | 'check_slow' | 'check_error' | 'check_timeout';

export interface FallbackLog {
  record(reason: AuthFallbackReason): void;
}

/** One log line per reason per interval (default 5 minutes). */
export const FALLBACK_LOG_INTERVAL_MS = 5 * 60_000;

/**
 * Counts fallbacks per reason and writes at most one line per reason per interval: the first
 * occurrence at once, then the count since the last line. The line carries the reason word and two
 * numbers only, never a token, claim, email or id, so a silent permanent fallback shows in the logs.
 */
export function createFallbackLog(options: {
  intervalMs?: number;
  now?: () => number;
  write?: (line: string) => void;
} = {}): FallbackLog {
  const intervalMs = options.intervalMs ?? FALLBACK_LOG_INTERVAL_MS;
  const now = options.now ?? Date.now;
  const write = options.write ?? ((line: string) => console.warn(line));
  const pending = new Map<AuthFallbackReason, number>();
  const lastWritten = new Map<AuthFallbackReason, number>();
  return {
    record(reason) {
      const count = (pending.get(reason) ?? 0) + 1;
      const t = now();
      const last = lastWritten.get(reason);
      if (last !== undefined && t - last < intervalMs) {
        pending.set(reason, count);
        return;
      }
      pending.set(reason, 0);
      lastWritten.set(reason, t);
      write(`[auth] sign-in check fell back to the remote path: reason=${reason} count=${count} window_s=${Math.round(intervalMs / 1000)}`);
    },
  };
}

const defaultFallbackLog = createFallbackLog();

/**
 * Production builder (app.ts, only when AUTH_VERIFY_MODE=local and no test deps are injected). Null
 * when the Supabase URL is not a plain https origin: the app then stays on the remote path.
 */
export function createLiveLocalAuthPath(supabaseUrl: string, cacheTtlMs: number): LocalAuthPath | null {
  const verify = createSupabaseJwtVerifier(supabaseUrl);
  if (!verify) return null;
  return {
    verify,
    staffCheck: createDefaultStaffAccessCheck(),
    cache: cacheTtlMs > 0 ? new StaffAuthCache({ ttlMs: cacheTtlMs }) : null,
  };
}

// ── Constants ────────────────────────────────────────────────────────

const BEARER_RE = /^Bearer\s+(\S+)$/;
const MAX_TOKEN_LENGTH = 4096;
const MIN_TOKEN_LENGTH = 16;

// ── Token extraction ─────────────────────────────────────────────────

export function extractBearerToken(authHeader: string | undefined): string | null {
  if (!authHeader) return null;

  // Reject array headers (duplicate)
  if (Array.isArray(authHeader)) return null;
  if (typeof authHeader !== 'string') return null;

  // Reject oversized
  if (authHeader.length > MAX_TOKEN_LENGTH) return null;

  const match = BEARER_RE.exec(authHeader);
  if (!match) return null;

  const token = match[1];
  // Basic sanity: JWT tokens have at least 2 dots and reasonable length
  if (token.length < MIN_TOKEN_LENGTH) return null;
  if (!token.includes('.')) return null;

  return token;
}

/**
 * Stable non-sensitive JSON for auth failures.
 * Never leaks token, user ID, or reason details beyond the invariant contract.
 */
export function authErrorBody(status: 401 | 403): Record<string, unknown> {
  return {
    error: {
      type: status === 401 ? 'authentication_error' : 'authorization_error',
      message: status === 401 ? 'Authentication required' : 'Insufficient permissions',
    },
  };
}

// ── JWT payload parsing (bounded, strict) ────────────────────────────

const MAX_JWT_PAYLOAD_BYTES = 4096;

/**
 * Parse the payload (middle segment) of a JWT and return the top-level claims.
 *
 * This is a STRICT, BOUNDED parse — rejects payloads larger than 4 KiB,
 * non-base64url characters, and non-object top-level JSON.
 *
 * Purpose: extract the `aal` claim from the verified JWT's top-level
 * claims. After getUser() validates the token server-side, we read the
 * `aal` claim from the parsed payload — NOT from app_metadata or
 * user_metadata which can be influenced by the user via profile updates.
 */
export function parseJwtPayload(token: string): Record<string, unknown> | null {
  const parts = token.split('.');
  if (parts.length !== 3) return null;

  const payloadB64 = parts[1];
  if (!payloadB64) return null;

  // Reject non-base64url characters
  if (!/^[A-Za-z0-9_-]+$/.test(payloadB64)) return null;

  // Size-bound the decode
  if (payloadB64.length > MAX_JWT_PAYLOAD_BYTES) return null;

  let decoded: string;
  try {
    // Add padding
    const padded = payloadB64.padEnd(payloadB64.length + ((4 - (payloadB64.length % 4)) % 4), '=');
    decoded = Buffer.from(padded, 'base64url').toString('utf8');
  } catch {
    return null;
  }

  // Must be valid JSON and an object at the top level
  try {
    const parsed = JSON.parse(decoded);
    if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) return null;
    return parsed as Record<string, unknown>;
  } catch {
    return null;
  }
}

/**
 * Derive AAL from the JWT payload's top-level `aal` claim.
 * Only accepts 'aal1' or 'aal2'. Anything else (missing, null, wrong type,
 * unknown string) → 'aal1' (fail safe).
 */
export function deriveAalFromJwt(token: string): string {
  const payload = parseJwtPayload(token);
  if (!payload) return 'aal1';

  const aal = payload.aal;
  if (aal === 'aal2') return 'aal2';
  // aal1 (or anything else) defaults to aal1
  return 'aal1';
}

// ── User info extraction from Supabase Auth response ────────────────

/**
 * Extract application-level user info from a Supabase Auth user response.
 *
 * AAL is derived from the validated JWT's top-level `aal` claim via
 * parseJwtPayload, NOT from app_metadata/user_metadata.
 *
 * `appRole`, `orgId`, and `active` are read from `app_metadata` which
 * is set server-side by the application (not user-influenceable via
 * normal profile APIs).
 */
function extractAuthUser(
  authUser: Record<string, unknown>,
  aal: string,
): AuthUser {
  const appMetadata = (authUser.app_metadata as Record<string, unknown>) ?? {};
  const userMetadata = (authUser.user_metadata as Record<string, unknown>) ?? {};

  const appRole: 'admin' | 'interviewer' | 'viewer' =
    (appMetadata.app_role as 'admin' | 'interviewer' | 'viewer') ??
    'viewer';

  const orgId: string | null =
    (appMetadata.org_id as string) ?? null;

  const isActive: boolean =
    (appMetadata.active as boolean) ?? true;

  // Access gate input: only Supabase-confirmed emails pass the allowlist
  // gate. OAuth `hd` is a hint only — never authorization.
  const emailVerified: boolean =
    (authUser.email_confirmed_at as string | null) != null;

  return {
    id: String(authUser.id ?? ''),
    email: (authUser.email as string) ?? null,
    aal,
    active: isActive,
    appRole,
    orgId,
    emailVerified,
  };
}

// ── Supabase Auth verification (injectable test seam) ────────────────

/**
 * Default getUser implementation: calls Supabase Auth's getUser(jwt).
 */
export function defaultGetUser(supabase: SupabaseClient): TokenVerifier {
  return async (token: string) => {
    return (supabase.auth as any).getUser(token) as Promise<{
      data: { user: Record<string, unknown> | null };
      error: { message: string } | null;
    }>;
  };
}

/**
 * Verify a bearer token against Supabase Auth.
 *
 * Injectable deps allows tests to mock Supabase Auth without a live provider.
 * The `getUser` function receives a JWT string and returns the expected shape.
 *
 * AAL is derived from the JWT payload's top-level `aal` claim after
 * Supabase Auth has verified the token signature server-side.
 */
export async function verifyToken(
  token: string,
  deps: {
    getUser?: TokenVerifier;
  } = {},
): Promise<AuthResult> {
  const getUser =
    deps.getUser ??
    (async (t: string) => {
      const client = getClient();
      return (client.auth as any).getUser(t) as Promise<{
        data: { user: Record<string, unknown> | null };
        error: { message: string } | null;
      }>;
    });

  let result: { data: { user: Record<string, unknown> | null }; error: { message: string } | null };
  try {
    result = await getUser(token);
  } catch {
    return { ok: false, status: 401, message: 'Token verification unavailable' };
  }

  if (result.error || !result.data?.user) {
    return { ok: false, status: 401, message: 'Invalid or expired token' };
  }

  // AAL is still derived from the JWT payload's top-level `aal` claim (never
  // from app_metadata/user_metadata, which are user-influenceable) and carried
  // on AuthUser for observability only.
  //
  // ADR-0011: `aal` is NOT an authorization input. No second factor is
  // required. Authorization is an ACTIVE entry in the server-held
  // screening_v2.email_allowlist plus the role held there, resolved on every
  // request by resolveFullAuth(). Reinstating MFA means restoring the gate
  // HERE and in resolveFullAuth() together — never one without the other —
  // alongside re-enabling enrollment in Supabase config.
  const aal = deriveAalFromJwt(token);

  const user = extractAuthUser(result.data.user, aal);

  // Active membership check
  if (!user.active) {
    return { ok: false, status: 403, message: 'Account is not active' };
  }

  return { ok: true, user };
}

// ── Express middleware ───────────────────────────────────────────────

/**
 * Express request augmentation.
 */
declare global {
  namespace Express {
    interface Request {
      /** Authenticated user, set by requireAuth middleware. */
      authUser?: AuthUser;
    }
  }
}

/**
 * Full authorization result: verified token + allowlist access + membership.
 */
export type FullAuthResult =
  | { ok: true; user: AuthUser }
  | { ok: false; status: 401 | 403; message: string };

/**
 * SINGLE shared full-authorization seam: bearer token → verified Supabase
 * email → allowlist/domain access resolver → server-held role → AAL gate.
 *
 * Used by BOTH the global requireAuth middleware and the livekit in-route
 * recruiter auth — there is deliberately NO weaker duplicate implementation.
 *
 *   - injected resolveAccess: the caller fully controls the access decision;
 *   - injected getUser only (legacy seam): the injected verifier encodes the
 *     server state (app_metadata) — unchanged pre-allowlist behavior;
 *   - live (no deps): defaultAccessResolver → resolve_allowlist_access RPC,
 *     which runs on EVERY request and denies inactive/missing/domain-
 *     mismatched/relinked entries even with a valid old JWT or a stale
 *     active membership row.
 *
 * Every failure path is a uniform generic 401/403 (never 500); resolver
 * errors fail closed (403).
 */
export async function resolveFullAuth(
  token: string,
  deps: {
    getUser?: TokenVerifier;
    resolveMembership?: MembershipResolver;
    resolveAccess?: AccessResolver;
  } = {},
  options: {
    /**
     * M039, opt-in: ONLY the global requireAuth passes this (app.ts). When the allowlist DENIES a
     * verified login, this decides whether it is a shared viewer. Other callers (the LiveKit in-route
     * recruiter auth) never pass it, so they never yield a shared principal. Ignored on the legacy
     * test seam (only `getUser` injected).
     */
    sharedCheck?: SharedPrincipalCheck;
    /**
     * M045 S7, opt-in: ONLY the global requireAuth passes this (app.ts), and only when
     * AUTH_VERIFY_MODE=local. Absent (the default, and every other caller): today's remote path.
     */
    local?: LocalAuthPath;
  } = {},
): Promise<FullAuthResult> {
  if (options.local) return resolveFullAuthLocal(token, deps, options.sharedCheck, options.local);
  return resolveFullAuthRemote(token, deps, options.sharedCheck);
}

/**
 * M045 S7, AUTH_VERIFY_MODE=local (see the header of this file and lib/jwt-verify.ts):
 *   1. verify the token locally: `invalid` is today's 401; `unavailable` (key set or library failure,
 *      an unknown kid, a correctly signed token with another issuer, audience, role or session
 *      shape) runs today's remote path for this request;
 *   2. a cached complete result for this token, user and session (AUTH_CACHE_TTL_MS) answers;
 *   3. otherwise `staff_access_check` (read-only, no locks; at most STAFF_CHECK_TIMEOUT_MS): `ok`
 *      grants exactly what today's path would and is cached; anything else runs today's remote path
 *      unchanged (first login, a link move, an email change, a membership change, a shared viewer,
 *      every denial, a timeout, every doubt).
 * Every fallback is counted by reason (createFallbackLog: one line per reason per 5 minutes).
 * Never rejects for an auth path: any throw falls back to the remote path, which itself never grants
 * on error.
 */
async function resolveFullAuthLocal(
  token: string,
  deps: {
    getUser?: TokenVerifier;
    resolveMembership?: MembershipResolver;
    resolveAccess?: AccessResolver;
  },
  sharedCheck: SharedPrincipalCheck | undefined,
  local: LocalAuthPath,
): Promise<FullAuthResult> {
  const fallbacks = local.fallbackLog ?? defaultFallbackLog;
  const fallBack = (reason: AuthFallbackReason): Promise<FullAuthResult> => {
    try {
      fallbacks.record(reason);
    } catch {
      // Counting never changes an answer.
    }
    return resolveFullAuthRemote(token, deps, sharedCheck);
  };

  let verified: Awaited<ReturnType<LocalTokenVerify>>;
  try {
    verified = await local.verify(token);
  } catch {
    verified = { kind: 'unavailable', reason: 'library' };
  }
  if (verified?.kind === 'invalid') return { ok: false, status: 401, message: 'Invalid or expired token' };
  if (verified?.kind !== 'ok') return fallBack(verified?.kind === 'unavailable' ? verified.reason : 'library');
  const { claims } = verified;

  let outcome: FastOutcome;
  try {
    const cache = local.cache;
    let ticket: StaffAuthTicket | null = null;
    if (cache && cache.enabled) {
      const hit = cache.lookup(token, claims.sub, claims.sessionId);
      if (hit) return { ok: true, user: hit };
      // Before the check starts: the clear counter and the time the entry's lifetime counts from.
      ticket = cache.ticket();
    }
    outcome = await fastStaffUser(token, claims, local.staffCheck, local.staffCheckTimeoutMs ?? STAFF_CHECK_TIMEOUT_MS);
    if ('user' in outcome && cache && ticket !== null) cache.store(token, claims, outcome.user, ticket);
  } catch {
    outcome = { reason: 'check_error' };
  }
  if ('user' in outcome) return { ok: true, user: outcome.user };
  return fallBack(outcome.reason);
}

type FastOutcome = { user: AuthUser } | { reason: 'no_email' | 'check_slow' | 'check_error' | 'check_timeout' };

/**
 * The read-only check's `ok`, turned into the AuthUser today's path would give: the same fields in
 * the same order (verifyToken's extractAuthUser, then resolveFullAuth's role and active). `email` is
 * the token's, which the check required to equal the login's current email (what getUser returns);
 * `aal` comes from the token exactly as today; `orgId` is the login's app_metadata.org_id as getUser
 * would report it. Null (the remote path) on any doubt.
 */
async function fastStaffUser(
  token: string,
  claims: VerifiedClaims,
  staffCheck: StaffAccessCheck,
  timeoutMs: number,
): Promise<FastOutcome> {
  const email = claims.email;
  if (email === null) return { reason: 'no_email' };
  // Today's resolver denies these before any database call; the remote path keeps that answer.
  if (normalizeEmailForAccess(email) === null) return { reason: 'no_email' };
  const TIMED_OUT = Symbol('timeout');
  const controller = new AbortController();
  let timer: ReturnType<typeof setTimeout> | undefined;
  let decision: StaffAccessDecision | typeof TIMED_OUT;
  try {
    const check = Promise.resolve(staffCheck(claims.sub, claims.sessionId, email, controller.signal));
    // A late rejection after the timeout must never become an unhandled rejection.
    check.catch(() => undefined);
    decision = await Promise.race([
      check,
      new Promise<typeof TIMED_OUT>((resolve) => {
        timer = setTimeout(() => resolve(TIMED_OUT), timeoutMs);
      }),
    ]);
  } catch {
    return { reason: 'check_error' };
  } finally {
    if (timer !== undefined) clearTimeout(timer);
  }
  if (decision === TIMED_OUT) {
    controller.abort();
    return { reason: 'check_timeout' };
  }
  if (!decision || (decision.status !== 'ok' && decision.status !== 'slow')) return { reason: 'check_error' };
  if (decision.status !== 'ok') return { reason: 'check_slow' };
  const role = decision.role;
  if (role !== 'admin' && role !== 'interviewer' && role !== 'viewer') return { reason: 'check_error' };
  return { user: {
    id: claims.sub,
    email,
    aal: deriveAalFromJwt(token),
    active: true,
    appRole: role,
    orgId: (decision.orgId ?? null) as string | null,
    emailVerified: true,
  } };
}

/** Today's full authorization path, unchanged (the body resolveFullAuth had before M045 S7). */
async function resolveFullAuthRemote(
  token: string,
  deps: {
    getUser?: TokenVerifier;
    resolveMembership?: MembershipResolver;
    resolveAccess?: AccessResolver;
  },
  sharedCheck: SharedPrincipalCheck | undefined,
): Promise<FullAuthResult> {
  const options = { sharedCheck };
  const result = await verifyToken(token, deps);
  if (!result.ok) return result;

  const legacySeam = !deps.resolveAccess && !!deps.getUser;
  let access: AccessResolution;
  try {
    access = deps.resolveAccess
      ? await deps.resolveAccess(result.user.id, result.user.email ?? '', result.user.emailVerified ?? false)
      : deps.getUser
        ? {
            // Legacy injected seam: role/active come from the injected
            // verifier (app_metadata) exactly as before the allowlist.
            ok: true,
            role: result.user.appRole,
            active: result.user.active,
          }
        : await defaultAccessResolver(
            result.user.id,
            result.user.email ?? '',
            result.user.emailVerified ?? false,
          );
  } catch {
    // Resolver failure fails closed — never 500, never silently grants.
    return { ok: false, status: 403, message: 'Insufficient permissions' };
  }
  if (!access.ok) {
    // M039: the allowlist denied. Only the global requireAuth asks whether this is a shared viewer
    // (verified organisation Google sign-in, no app role); anything else is today's 403.
    if (options.sharedCheck && !legacySeam) {
      let shared = false;
      try {
        shared = (await options.sharedCheck(token, result.user)) === true;
      } catch {
        shared = false;
      }
      if (shared) {
        return {
          ok: true,
          user: { ...result.user, appRole: 'viewer', active: true, orgId: null, shared: true },
        };
      }
    }
    // Uniform generic 403 — never distinguishes wrong-domain from
    // not-allowlisted/disabled/missing.
    return { ok: false, status: 403, message: 'Insufficient permissions' };
  }

  // Membership mirrors the SERVER-HELD role (the resolver RPC just
  // upserted recruiter_memberships), or the injected resolver when one is
  // provided. Never the client.
  let membership: { role: 'admin' | 'interviewer' | 'viewer'; active: boolean } | null;
  try {
    membership = deps.resolveMembership
      ? await deps.resolveMembership(result.user.id)
      : { role: access.role, active: access.active };
  } catch {
    return { ok: false, status: 403, message: 'Insufficient permissions' };
  }
  if (!membership || !membership.active) {
    return { ok: false, status: 403, message: 'Insufficient permissions' };
  }

  // ADR-0011: no AAL2 gate here. Authorization is the ACTIVE allowlist entry
  // resolved above plus the server-held role; per-route role gates apply on
  // top. See the matching note in verifyToken().

  return {
    ok: true,
    user: {
      ...result.user,
      active: true,
      appRole: membership.role,
    },
  };
}

/**
 * Factory: creates a requireAuth middleware with optional injected deps.
 * When authDeps is provided, its getUser is used instead of the live
 * Supabase Auth client — enabling DI test seams without live provider.
 *
 * The middleware is a thin adapter over resolveFullAuth (the single shared
 * full-authorization seam) — same token → verified email → allowlist
 * resolver → role/AAL path as every other authenticated surface.
 */
export function createRequireAuth(
  authDeps?: {
    getUser?: TokenVerifier;
    resolveMembership?: MembershipResolver;
    resolveAccess?: AccessResolver;
  },
  options: { sharedCheck?: SharedPrincipalCheck; local?: LocalAuthPath } = {},
) {
  const deps = authDeps
    ? { getUser: authDeps.getUser, resolveMembership: authDeps.resolveMembership, resolveAccess: authDeps.resolveAccess }
    : {};
  return (req: Request, res: Response, next: NextFunction): void => {
    const raw = req.headers.authorization;
    const token = extractBearerToken(raw);

    if (!token) {
      res.status(401).json(authErrorBody(401));
      return;
    }

    resolveFullAuth(token, deps, options.local
      ? { sharedCheck: options.sharedCheck, local: options.local }
      : { sharedCheck: options.sharedCheck })
      .then((result) => {
        if (!result.ok) {
          res.status(result.status).json(authErrorBody(result.status));
          return;
        }
        req.authUser = result.user;
        next();
      })
      .catch(() => {
        // Safety net only — resolveFullAuth never rejects for auth paths.
        res.status(401).json(authErrorBody(401));
      });
  };
}

/** Default requireAuth using live Supabase client. */
export const requireAuth = createRequireAuth();

// ── Public route allowlist helper ────────────────────────────────────

/**
 * Pattern-based route allowlist. Matches method + path patterns.
 * Used to skip auth middleware for enumerated public endpoints.
 */
export const PUBLIC_ROUTES: { method: string; path: string }[] = [
  { method: 'GET', path: '/api/health' },
  { method: 'POST', path: '/api/csp-report' },
  // Each route below performs its own candidate-grant or worker authentication.
  { method: 'POST', path: '/api/livekit/exchange' },
  { method: 'POST', path: '/api/livekit/preflight' },
  { method: 'POST', path: '/api/livekit/worker-context' },
  { method: 'POST', path: '/api/livekit/grant/recording' },
  // Phase 9 L4: exact public allowlist entries. Each public candidate route
  // validates its invite/appeal token inline BEFORE any DB write. /api/me and
  // all recruiter/admin routes remain authenticated (NOT added here).
  { method: 'GET', path: '/api/status' },
  { method: 'GET', path: '/api/candidate-consent/template' },
  { method: 'POST', path: '/api/candidate-consent/status' },
  { method: 'POST', path: '/api/candidate-consent/submit' },
  { method: 'POST', path: '/api/appeals' },
  // R1 candidate routes. Each authenticates inline with the link token (or the
  // attempt token + nonce) BEFORE any read or write that depends on it; none of
  // them accepts or creates a recruiter session. Exact method+path only.
  { method: 'POST', path: '/api/r1/status' },
  { method: 'POST', path: '/api/r1/consent-template' },
  { method: 'POST', path: '/api/r1/consent' },
  { method: 'POST', path: '/api/r1/consent/withdraw' },
  { method: 'POST', path: '/api/r1/preflight' },
  { method: 'POST', path: '/api/r1/attempts' },
  { method: 'POST', path: '/api/r1/exchange' },
  { method: 'POST', path: '/api/r1/ready' },
  // M034 (dark): the Meet bridge exchange authenticates inline with its single-use bridge
  // ticket before any dependent read or write. Exact method+path only.
  { method: 'POST', path: '/api/r1/meet/exchange' },
  // The bridge page's tile health report: authenticates inline with the same ticket (claimed only).
  { method: 'POST', path: '/api/r1/meet/tile-report' },
  // M035 S06 (dark): Lexy's public booking link. No session and no link token: each operation answers
  // 503 booking_disabled before any read while the public booking flag is off (an early boundary in
  // app.ts), and a manage operation authenticates inline with its manage token. Exact method+path
  // only: HEAD, other verbs, trailing slashes and suffixes stay behind recruiter authentication.
  { method: 'GET', path: '/api/r1/book/consent-template' },
  { method: 'GET', path: '/api/r1/book/slots' },
  { method: 'POST', path: '/api/r1/book' },
  { method: 'POST', path: '/api/r1/book/manage' },
  { method: 'POST', path: '/api/r1/book/manage/move' },
  { method: 'POST', path: '/api/r1/book/manage/cancel' },
  { method: 'POST', path: '/api/r1/book/manage/consent' },
];

export function isPublicRoute(method: string, path: string): boolean {
  if (PUBLIC_ROUTES.some((r) => r.method === method && r.path === path)) return true;
  // Candidate recording upload and completion are grant-authenticated inside the route.
  return method === 'POST' && /^\/api\/livekit\/[0-9a-f-]{36}\/(recording|complete)$/i.test(path);
}

// ── Test helper: create a token verifier that always returns a given user ──

/**
 * Create a mock getUser that returns a fixed AuthUser for testing.
 */
export function mockAuthGetUser(user: AuthUser, token: string): TokenVerifier {
  const expectedPayload = parseJwtPayload(token);
  const aal = expectedPayload?.aal === 'aal2' ? 'aal2' : user.aal;

  return async (t: string) => {
    if (t !== token) {
      return { data: { user: null }, error: { message: 'Token mismatch' } };
    }
    return {
      data: {
        user: {
          id: user.id,
          email: user.email,
          app_metadata: {
            app_role: user.appRole,
            org_id: user.orgId,
            active: user.active,
          },
        },
      },
      error: null,
    };
  };
}
