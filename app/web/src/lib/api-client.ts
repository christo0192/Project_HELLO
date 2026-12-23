/**
 * API client that attaches the Supabase bearer access token to every request.
 *
 * Token is obtained from the in-memory Supabase session — the single source
 * of truth.  No token copy is stored in localStorage/sessionStorage/cookies
 * or leaked to URL/log/error/DOM by this module.
 *
 * Supabase-js v2 persistence note:
 *   Supabase-js persists the session to localStorage by default in browser
 *   environments (via the built-in `getItem`/`setItem` calls on the
 *   `supabase.auth` client).  This is Supabase's own SDK behaviour and is
 *   NOT a second copy — it is the same session that the SDK manages.
 *   Upon page reload, Supabase rehydrates the session from localStorage
 *   into memory, and THIS module reads the access_token from the in-memory
 *   session object.  The localStorage copy is managed entirely by the
 *   Supabase SDK internals and is never read/written by our code.
 *
 *   SECURITY: The localStorage value is **plaintext JSON** (not encrypted).
 *   Any script executing in this origin can read it via
 *   `localStorage.getItem('sb-*-auth-token')`.  Mitigation relies on the
 *   strict CSP (no unsafe-inline, no unsafe-eval) enforced at build time
 *   and the fact that our code never reads/writes localStorage directly.
 */

import { supabase } from './supabase';

const BASE_URL = import.meta.env.VITE_API_BASE ?? 'http://localhost:8787';

export class ApiError extends Error {
  status: number;
  /**
   * The machine code the API sent, or null when it sent none. For deciding
   * what to do and for looking up copy (api-error-copy.ts), never for printing.
   * `message` still holds what it always did, because phoneErrors.ts, lib/r1.ts
   * and others read their codes from it.
   */
  code: string | null;
  /**
   * The request field the API named in a refusal (`{"error": ..., "field": "<name>"}`), or null. A
   * form uses it to put the refusal next to its field; it is never printed.
   */
  field: string | null;
  /**
   * The request keys the API named in a refusal (`{"error": "unsupported_filter", "keys": [...]}`), or
   * null when it named none. For deciding what to do, never for printing.
   */
  keys: string[] | null;
  /** A 429's `Retry-After` in milliseconds (seconds form only), or null. Added for the Ask Hiku poll (M047). */
  retryAfterMs: number | null = null;
  /** The `error.reason` of an `{error: {code, reason}}` refusal (identifier-like only), or null. Ask Hiku upload. */
  reason: string | null = null;
  /**
   * M052: the refusal code next to a bare `error` (`{"error": "refused", "code": "too_many"}`,
   * identifier-like only), or null. The WhatsApp page turns it into a sentence; never printed as is.
   */
  refusal: string | null = null;
  /**
   * M057: the parsed JSON body of the refusal, or null. Only for a page that needs a refusal's
   * structured fields (Bot knowledge reads `reasons`, `version`, `items`); never printed as is.
   */
  body: unknown = null;
  constructor(message: string, status: number, code: string | null = null, field: string | null = null, keys: string[] | null = null) {
    super(message);
    this.name = 'ApiError';
    this.status = status;
    this.code = code;
    this.field = field;
    this.keys = keys;
  }
}

/**
 * Custom event dispatched when the API returns a 401 Unauthorized.
 * The AuthProvider listens for this to clear the session.
 */
export const AUTH_UNAUTHORIZED_EVENT = 'auth:unauthorized';

function dispatchUnauthorized(): void {
  if (typeof window !== 'undefined') {
    window.dispatchEvent(new CustomEvent(AUTH_UNAUTHORIZED_EVENT));
  }
}

function errorMessageFromBody(data: unknown, fallback: string): string {
  if (!data || typeof data !== 'object') return fallback;
  const body = data as { error?: unknown; message?: unknown };
  if (typeof body.error === 'string' && body.error.trim()) return body.error;
  if (body.error && typeof body.error === 'object') {
    const nested = body.error as { message?: unknown; type?: unknown };
    if (typeof nested.message === 'string' && nested.message.trim()) return nested.message;
    if (typeof nested.type === 'string' && nested.type.trim()) return nested.type;
  }
  if (typeof body.message === 'string' && body.message.trim()) return body.message;
  return fallback;
}

/** The field a refusal names: a short dotted name, nothing else. */
function errorFieldFromBody(data: unknown): string | null {
  if (!data || typeof data !== 'object') return null;
  const { field } = data as { field?: unknown };
  return typeof field === 'string' && /^[a-z_][a-z0-9_.]{0,127}$/i.test(field) ? field : null;
}

/** The `keys` a refusal named: identifier-like strings only, at most 50; null without a list. */
function errorKeysFromBody(data: unknown): string[] | null {
  if (!data || typeof data !== 'object') return null;
  const { keys } = data as { keys?: unknown };
  if (!Array.isArray(keys)) return null;
  return keys.filter((k): k is string => typeof k === 'string' && /^[a-z_][a-z0-9_]{0,63}$/i.test(k)).slice(0, 50);
}

/** The envelope's `error.reason` (a scanner or guard status, identifier-like), or null. */
function errorReasonFromBody(data: unknown): string | null {
  if (!data || typeof data !== 'object') return null;
  const { error } = data as { error?: unknown };
  if (!error || typeof error !== 'object') return null;
  const { reason } = error as { reason?: unknown };
  return typeof reason === 'string' && /^[A-Za-z_][A-Za-z0-9_]{0,63}$/.test(reason) ? reason : null;
}

/** M052: `{error: '<code>', code: '<code>'}`'s second code (identifier-like), or null. */
function errorRefusalFromBody(data: unknown): string | null {
  if (!data || typeof data !== 'object') return null;
  const { error, code } = data as { error?: unknown; code?: unknown };
  if (typeof error !== 'string') return null;
  return typeof code === 'string' && /^[a-z_][a-z0-9_]{0,63}$/.test(code) ? code : null;
}

/** A bare `error` that reads as a code, or the envelope's `error.type` (else its identifier-like `error.code`). A sentence is not a code. */
function errorCodeFromBody(data: unknown): string | null {
  if (!data || typeof data !== 'object') return null;
  const { error } = data as { error?: unknown };
  if (typeof error === 'string') return /^\S+$/.test(error) ? error : null;
  if (error && typeof error === 'object') {
    const { type, code } = error as { type?: unknown; code?: unknown };
    if (typeof type === 'string' && type.trim()) return type;
    // The Ask Hiku routes (M047) answer `{error: {code, message?}}`.
    if (typeof code === 'string' && /^[a-z_][a-z0-9_]{0,63}$/i.test(code)) return code;
  }
  return null;
}

async function parseError(res: Response): Promise<never> {
  let message = `${res.status} ${res.statusText}`;
  let code: string | null = null;
  let field: string | null = null;
  let keys: string[] | null = null;
  let parsedBody: unknown = null;
  try {
    const data: unknown = await res.json();
    parsedBody = data;
    message = errorMessageFromBody(data, message);
    code = errorCodeFromBody(data);
    field = errorFieldFromBody(data);
    keys = errorKeysFromBody(data);
  } catch {
    // ignore non-JSON error bodies
  }
  const error = new ApiError(message, res.status, code, field, keys);
  error.reason = errorReasonFromBody(parsedBody);
  error.refusal = errorRefusalFromBody(parsedBody);
  error.body = parsedBody;
  const retryAfter = Number(res.headers?.get?.('Retry-After') ?? NaN);
  if (Number.isFinite(retryAfter) && retryAfter >= 0) error.retryAfterMs = Math.round(retryAfter * 1000);
  throw error;
}

async function request<T>(path: string, init?: RequestInit): Promise<T> {
  // Get the current access token from the Supabase session (in memory).
  // Defensive: handle case where getSession() might fail or return unexpected
  // shape (e.g. in tests without full Supabase config).
  let token: string | null = null;
  try {
    const result = await supabase.auth.getSession();
    token = result?.data?.session?.access_token ?? null;
  } catch {
    // Silently continue without token if session check fails.
    token = null;
  }

  const headers: Record<string, string> = {
    ...((init?.body && !(init.body instanceof FormData)
      ? { 'Content-Type': 'application/json' }
      : {}) as Record<string, string>),
    ...(init?.headers as Record<string, string> | undefined),
  };

  // Attach Bearer token if available — never leak to URL/log/error/DOM.
  if (token) {
    headers['Authorization'] = `Bearer ${token}`;
  }

  let res: Response;
  try {
    res = await fetch(`${BASE_URL}${path}`, {
      ...init,
      headers,
    });
  } catch {
    throw new ApiError(
      'Could not reach the server. Is the API running on ' + BASE_URL + '?',
      0,
    );
  }

  // 401 → dispatch event so AuthProvider can clear session
  if (res.status === 401) {
    dispatchUnauthorized();
  }

  if (!res.ok) return parseError(res);
  if (res.status === 204) return undefined as T;
  return (await res.json()) as T;
}

/**
 * The file name in a `Content-Disposition` header (`filename="…"`, or the RFC 5987 `filename*=UTF-8''…`),
 * cut to its last path part; null when there is none or it is unusable.
 */
export function dispositionFilename(header: string | null): string | null {
  if (!header) return null;
  let name: string | null = null;
  const star = /filename\*\s*=\s*(?:UTF-8|utf-8)''([^;]+)/.exec(header);
  if (star) {
    try {
      name = decodeURIComponent(star[1].trim());
    } catch {
      name = null;
    }
  }
  if (!name) {
    const plain = /filename\s*=\s*(?:"([^"]*)"|([^;]+))/.exec(header);
    name = plain ? (plain[1] ?? plain[2] ?? '').trim() : null;
  }
  if (!name) return null;
  const last = name.split(/[\\/]/).pop()?.trim() ?? '';
  return last && last !== '.' && last !== '..' ? last : null;
}

/**
 * A non-JSON answer (the Ask Hiku report CSV, M047) as a Blob and the server's file name
 * (`Content-Disposition`), with the same bearer token, 401 event and error parsing as `request`.
 */
async function requestFile(path: string, init?: RequestInit): Promise<{ blob: Blob; filename: string | null }> {
  let token: string | null = null;
  try {
    const result = await supabase.auth.getSession();
    token = result?.data?.session?.access_token ?? null;
  } catch {
    token = null;
  }
  const headers: Record<string, string> = { ...(init?.headers as Record<string, string> | undefined) };
  if (token) headers['Authorization'] = `Bearer ${token}`;
  let res: Response;
  try {
    res = await fetch(`${BASE_URL}${path}`, { ...init, headers });
  } catch {
    throw new ApiError('Could not reach the server. Is the API running on ' + BASE_URL + '?', 0);
  }
  if (res.status === 401) dispatchUnauthorized();
  if (!res.ok) return parseError(res);
  return { blob: await res.blob(), filename: dispositionFilename(res.headers.get('Content-Disposition')) };
}

export const apiClient = {
  request,
  requestFile,
  BASE_URL,
};
