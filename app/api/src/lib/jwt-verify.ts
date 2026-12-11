/**
 * M045 S7 (design 2B.1): verify a Supabase access token locally, with the project's published key.
 *
 * Used ONLY when `AUTH_VERIFY_MODE=local` (lib/auth.ts). The default `remote` never loads a key and
 * never calls anything here.
 *
 * The verdict for one token is one of three, and the caller treats them very differently:
 *   ok           signature, algorithm and every claim below hold: the caller may go on to the
 *                cached or read-only access check.
 *   invalid      the token itself is bad: 401, exactly as today's remote check answers. Never cached.
 *   unavailable  the key set could not be fetched, or the library failed in a way that does not prove
 *                the token bad: the caller runs TODAY'S remote path for this request (Supabase Auth
 *                getUser, then the allowlist). Never "open": nothing is accepted unverified.
 *
 * What a token must be to be `ok`:
 *   - protected header `alg` exactly `ES256`, checked before any key lookup (so `none`, `HS256` and
 *     every other algorithm, including tokens shaped like the legacy anon and service-role keys,
 *     never reach a key); the library is also pinned to `algorithms: ['ES256']`;
 *   - a valid signature by a key from `${SUPABASE_URL}/auth/v1/.well-known/jwks.json`, chosen by
 *     the token's `kid` (the token's `jku`, `x5u` or `jwk` headers are never used: the key comes only
 *     from that one https URL);
 *   - `iss` = `${SUPABASE_URL}/auth/v1`, `aud` = `authenticated`, `role` = `authenticated`;
 *   - `sub` and `session_id` canonical lower-case UUIDs (what Supabase issues);
 *   - `exp` present and not passed (5 s clock tolerance), `iat` present and at most 5 s in the
 *     future, `nbf` (if any) not in the future (5 s tolerance).
 *
 * The key set (createJwksKeySet): fetched on first use, kept 10 minutes; a token whose `kid` is not in
 * the set triggers at most ONE refetch per 60 s (a key rotation lists both keys, so the new `kid`
 * appears on the next refetch); after a failed fetch no new fetch for 10 s. Every fetch has a total
 * deadline of 2 s INCLUDING the body (jose's own remote set bounds only the wait for headers, so a
 * stalled body would hang every sign-in behind it; that is why this file fetches the set itself and
 * hands it to jose's `createLocalJWKSet`), refuses redirects, and refuses bodies over 64 KB. Only
 * public EC P-256 keys with a `kid` are kept; a set with none is treated as an outage. Expired
 * keys are never used after a failed refresh: the request falls back to the remote path instead.
 *
 * Nothing here logs, and no error, verdict or thrown value carries the token, a claim or a key.
 */

import { createLocalJWKSet, decodeProtectedHeader, jwtVerify, type JSONWebKeySet, type JWTVerifyGetKey } from 'jose';

export type AuthVerifyMode = 'remote' | 'local';

/**
 * `AUTH_VERIFY_MODE`: `local` (trimmed, any case) = local verification; unset, blank, `remote` or
 * anything else = `remote`, today's path (fail to the old, slower path). Never throws.
 */
export function readAuthVerifyMode(raw: string | undefined = process.env.AUTH_VERIFY_MODE): AuthVerifyMode {
  return typeof raw === 'string' && raw.trim().toLowerCase() === 'local' ? 'local' : 'remote';
}

/** The claims the caller needs from a verified token. `email` is null when absent or not a string. */
export interface VerifiedClaims {
  readonly sub: string;
  readonly sessionId: string;
  readonly email: string | null;
  /** `exp` in epoch milliseconds. */
  readonly expMs: number;
}

export type LocalVerifyResult =
  | { readonly kind: 'ok'; readonly claims: VerifiedClaims }
  | { readonly kind: 'invalid' }
  | { readonly kind: 'unavailable' };

export type LocalTokenVerify = (token: string) => Promise<LocalVerifyResult>;

const INVALID: LocalVerifyResult = Object.freeze({ kind: 'invalid' });
const UNAVAILABLE: LocalVerifyResult = Object.freeze({ kind: 'unavailable' });

/** Lower-case canonical UUID only: what Supabase issues for user and session ids. */
const CANONICAL_UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

/** Clock tolerance, seconds (design 2B.1). */
export const CLOCK_TOLERANCE_SEC = 5;

/** jose errors that prove the TOKEN bad (a 401). Anything else is `unavailable` (remote path). */
const TOKEN_ERROR_CODES: ReadonlySet<string> = new Set([
  'ERR_JOSE_ALG_NOT_ALLOWED',
  'ERR_JWS_INVALID',
  'ERR_JWT_INVALID',
  'ERR_JWS_SIGNATURE_VERIFICATION_FAILED',
  'ERR_JWT_CLAIM_VALIDATION_FAILED',
  'ERR_JWT_EXPIRED',
  // Thrown by the key set only AFTER a refetch still did not list the token's `kid`.
  'ERR_JWKS_NO_MATCHING_KEY',
]);

function isTokenError(err: unknown): boolean {
  if (err instanceof KeySetUnavailable) return false;
  const code = (err as { code?: unknown } | null)?.code;
  return typeof code === 'string' && TOKEN_ERROR_CODES.has(code);
}

/** The key set could not answer (fetch failed, timed out, bad body, or an unknown `kid` in cooldown). */
export class KeySetUnavailable extends Error {
  constructor(reason: string) {
    super(`key set unavailable: ${reason}`);
    this.name = 'KeySetUnavailable';
  }
}

export interface JwksKeySetOptions {
  /** `${SUPABASE_URL}/auth/v1/.well-known/jwks.json` in production (https only, createSupabaseJwtVerifier). */
  readonly url: URL;
  /** Test seam; production uses the platform fetch. */
  readonly fetchImpl?: typeof fetch;
  /** Test seam; production uses Date.now. */
  readonly now?: () => number;
  /** How long a fetched set is used, ms (design: 10 min). */
  readonly cacheMaxAgeMs?: number;
  /** At most one refetch for an unknown `kid` per this many ms (design: 60 s). */
  readonly unknownKidCooldownMs?: number;
  /** After a failed fetch, no new fetch for this many ms. */
  readonly failureBackoffMs?: number;
  /** Total deadline of one fetch, headers AND body, ms. */
  readonly timeoutMs?: number;
  /** Largest accepted body, bytes. */
  readonly maxBytes?: number;
}

/** A public EC P-256 key for ES256 signatures with a kid, and no private part. */
function isUsableEs256Key(key: unknown): boolean {
  if (!key || typeof key !== 'object') return false;
  const k = key as Record<string, unknown>;
  return k.kty === 'EC'
    && k.crv === 'P-256'
    && typeof k.x === 'string'
    && typeof k.y === 'string'
    && k.d === undefined
    && typeof k.kid === 'string' && k.kid.length > 0
    && (k.alg === undefined || k.alg === 'ES256')
    && (k.use === undefined || k.use === 'sig');
}

export const JWKS_DEFAULTS = Object.freeze({
  cacheMaxAgeMs: 10 * 60_000,
  unknownKidCooldownMs: 60_000,
  failureBackoffMs: 10_000,
  timeoutMs: 2_000,
  maxBytes: 64 * 1024,
});

export interface JwksKeySet {
  readonly getKey: JWTVerifyGetKey;
  /** Number of fetches started so far (tests and the bound proof). */
  fetchCount(): number;
}

/** See the header: a bounded, cached key set built on jose's createLocalJWKSet. */
export function createJwksKeySet(options: JwksKeySetOptions): JwksKeySet {
  const fetchImpl = options.fetchImpl ?? ((input: Parameters<typeof fetch>[0], init?: Parameters<typeof fetch>[1]) => globalThis.fetch(input, init));
  const now = options.now ?? Date.now;
  const cacheMaxAgeMs = options.cacheMaxAgeMs ?? JWKS_DEFAULTS.cacheMaxAgeMs;
  const unknownKidCooldownMs = options.unknownKidCooldownMs ?? JWKS_DEFAULTS.unknownKidCooldownMs;
  const failureBackoffMs = options.failureBackoffMs ?? JWKS_DEFAULTS.failureBackoffMs;
  const timeoutMs = options.timeoutMs ?? JWKS_DEFAULTS.timeoutMs;
  const maxBytes = options.maxBytes ?? JWKS_DEFAULTS.maxBytes;
  const href = options.url.href;

  let local: ReturnType<typeof createLocalJWKSet> | null = null;
  let fetchedAt = Number.NEGATIVE_INFINITY;
  let lastAttemptAt = Number.NEGATIVE_INFINITY;
  let lastFailureAt = Number.NEGATIVE_INFINITY;
  let pending: Promise<void> | null = null;
  let fetches = 0;

  async function fetchOnce(): Promise<void> {
    const controller = new AbortController();
    let timer: ReturnType<typeof setTimeout> | undefined;
    const deadline = new Promise<never>((_, reject) => {
      timer = setTimeout(() => {
        controller.abort();
        reject(new KeySetUnavailable('timeout'));
      }, timeoutMs);
    });
    try {
      const work = (async () => {
        const res = await fetchImpl(href, {
          method: 'GET',
          headers: { accept: 'application/json' },
          redirect: 'error',
          signal: controller.signal,
        });
        if (res.status !== 200) throw new KeySetUnavailable('status');
        const declared = Number(res.headers.get('content-length'));
        if (Number.isFinite(declared) && declared > maxBytes) throw new KeySetUnavailable('too large');
        const text = await res.text();
        if (text.length > maxBytes) throw new KeySetUnavailable('too large');
        let json: unknown;
        try {
          json = JSON.parse(text);
        } catch {
          throw new KeySetUnavailable('not json');
        }
        if (!json || typeof json !== 'object' || !Array.isArray((json as { keys?: unknown }).keys)) {
          throw new KeySetUnavailable('not a key set');
        }
        // Only public P-256 signing keys with a kid are ever used. A set with none (empty, or only
        // other kinds) is an outage of the key endpoint, not a reason to refuse every token: the
        // requests then take the remote path.
        const usable = ((json as { keys: unknown[] }).keys).filter(isUsableEs256Key);
        if (usable.length === 0) throw new KeySetUnavailable('no usable key');
        // createLocalJWKSet validates the set's shape and throws on a malformed one.
        return createLocalJWKSet({ keys: usable } as JSONWebKeySet);
      })();
      // When the deadline wins, `work` still settles later (the abort rejects it): never let that
      // become an unhandled rejection.
      work.catch(() => undefined);
      const set = await Promise.race([work, deadline]);
      local = set;
      fetchedAt = now();
    } finally {
      if (timer !== undefined) clearTimeout(timer);
    }
  }

  async function reload(): Promise<void> {
    if (!pending) {
      lastAttemptAt = now();
      fetches += 1;
      pending = fetchOnce()
        .catch((err: unknown) => {
          lastFailureAt = now();
          throw err;
        })
        .finally(() => {
          pending = null;
        });
    }
    try {
      await pending;
    } catch {
      throw new KeySetUnavailable('fetch failed');
    }
  }

  const getKey: JWTVerifyGetKey = async (protectedHeader, token) => {
    const t = now();
    let fetchedForThisCall = false;
    if (!local || t - fetchedAt >= cacheMaxAgeMs) {
      if (lastFailureAt >= lastAttemptAt && t - lastFailureAt < failureBackoffMs) {
        throw new KeySetUnavailable('backing off after a failed fetch');
      }
      await reload();
      fetchedForThisCall = true;
    }
    try {
      return await local!(protectedHeader, token);
    } catch (err) {
      if ((err as { code?: unknown } | null)?.code !== 'ERR_JWKS_NO_MATCHING_KEY') throw err;
      // The set was fetched for this very call and still does not list the `kid`: that fetch was the
      // one refetch; the token is not signed by a key of this project (a 401).
      if (fetchedForThisCall) throw err;
      if (now() - lastAttemptAt < unknownKidCooldownMs) {
        // No refetch allowed yet: do not call a possibly new key's token invalid; let the remote
        // path decide this request.
        throw new KeySetUnavailable('unknown kid during cooldown');
      }
      await reload();
      // Still unknown after the refetch: the token's `kid` is not this project's (a 401).
      return await local!(protectedHeader, token);
    }
  };

  return { getKey, fetchCount: () => fetches };
}

export interface LocalTokenVerifierOptions {
  /** `${SUPABASE_URL}/auth/v1`. */
  readonly issuer: string;
  readonly getKey: JWTVerifyGetKey;
  /** Test seam; production uses Date.now. */
  readonly now?: () => number;
}

/** See the header. Never throws: every failure is `invalid` or `unavailable`. */
export function createLocalTokenVerifier(options: LocalTokenVerifierOptions): LocalTokenVerify {
  const { issuer, getKey } = options;
  const now = options.now ?? Date.now;
  return async (token: string): Promise<LocalVerifyResult> => {
    try {
      let alg: unknown;
      try {
        alg = decodeProtectedHeader(token).alg;
      } catch {
        return INVALID;
      }
      // Before any key lookup: only ES256 (no `none`, no HS256 legacy-secret tokens).
      if (alg !== 'ES256') return INVALID;

      const at = now();
      let payload: Record<string, unknown>;
      try {
        ({ payload } = await jwtVerify(token, getKey, {
          algorithms: ['ES256'],
          issuer,
          audience: 'authenticated',
          clockTolerance: CLOCK_TOLERANCE_SEC,
          currentDate: new Date(at),
          requiredClaims: ['exp', 'iat', 'sub'],
        }));
      } catch (err) {
        return isTokenError(err) ? INVALID : UNAVAILABLE;
      }

      if (payload.role !== 'authenticated') return INVALID;
      const sub = payload.sub;
      if (typeof sub !== 'string' || !CANONICAL_UUID.test(sub)) return INVALID;
      const sessionId = payload.session_id;
      if (typeof sessionId !== 'string' || !CANONICAL_UUID.test(sessionId)) return INVALID;
      const exp = payload.exp;
      const iat = payload.iat;
      if (typeof exp !== 'number' || !Number.isFinite(exp)) return INVALID;
      if (typeof iat !== 'number' || !Number.isFinite(iat)) return INVALID;
      if (iat > at / 1000 + CLOCK_TOLERANCE_SEC) return INVALID;
      const email = typeof payload.email === 'string' ? payload.email : null;
      return Object.freeze({
        kind: 'ok' as const,
        claims: Object.freeze({ sub, sessionId, email, expMs: exp * 1000 }),
      });
    } catch {
      return UNAVAILABLE;
    }
  };
}

/**
 * Production builder: the key set and the verifier for one Supabase project. Returns null (the
 * caller then stays on the remote path) unless `supabaseUrl` is a plain https origin.
 */
export function createSupabaseJwtVerifier(supabaseUrl: string): LocalTokenVerify | null {
  let base: URL;
  try {
    base = new URL(supabaseUrl.trim());
  } catch {
    return null;
  }
  if (base.protocol !== 'https:' || base.username || base.password || base.search || base.hash) return null;
  const root = `${base.origin}${base.pathname.replace(/\/+$/, '')}`;
  const keySet = createJwksKeySet({ url: new URL(`${root}/auth/v1/.well-known/jwks.json`) });
  return createLocalTokenVerifier({ issuer: `${root}/auth/v1`, getKey: keySet.getKey });
}
