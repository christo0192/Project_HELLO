/**
 * M045 S7 (design 2B.2): remember a COMPLETE, SUCCESSFUL staff sign-in check for a short while.
 *
 * Used only in `AUTH_VERIFY_MODE=local` (lib/auth.ts), and only AFTER the token itself was verified
 * locally on this very request (signature, algorithm, issuer, audience, role, expiry: every request,
 * hit or miss). What the cache saves is the read-only access check (staff_access_check, 0182): that
 * the user and session are still live and that the allowlist and membership still agree.
 *
 *   key       SHA-256 of the token (hex). The raw token is never stored, logged or used as a key, and
 *             neither is its hash logged; the map is private to the instance.
 *   value     the full AuthUser the request would have been given (id, email, aal, active, appRole,
 *             orgId, emailVerified, and the `shared` flag), plus the token's `sub` and `session_id`.
 *             A hit also requires the verified `sub` and `session_id` of THIS request to equal the
 *             stored ones, so an entry can never answer for another token or another user.
 *   stored    successes only, staff only: an entry is refused when the user is not active or is a
 *             shared viewer (M039: the shared viewer's off switch is read on every request by
 *             resolve_shared_viewer_access, so it is never cached). Failures (401/403) are never
 *             stored.
 *   lifetime  min(AUTH_CACHE_TTL_MS, the token's `exp`), counted from the moment the access check
 *             STARTED (the ticket), not from when its answer arrived: a slow check never stretches the
 *             window past the TTL. AUTH_CACHE_TTL_MS is at most 60000.
 *   bound     at most 5,000 entries, least recently used dropped first.
 *   cleared   `invalidateStaffAuthCaches()` (the admin allowlist and membership routes, routes/admin.ts)
 *             drops every entry of every cache in this process at once, and a check that STARTED before
 *             the clear may not store its (possibly stale) answer after it (the ticket).
 *
 * `AUTH_CACHE_TTL_MS`: an integer 0..60000 (ms); unset, blank, 0, or anything else (not an integer,
 * above 60000) = 0 = off: nothing is stored and every request runs the access check.
 */

import { createHash } from 'node:crypto';
import type { AuthUser } from './auth.js';

export const AUTH_CACHE_MAX_TTL_MS = 60_000;
export const AUTH_CACHE_MAX_ENTRIES = 5_000;

/** `AUTH_CACHE_TTL_MS` as read now (see the header). Never throws. */
export function readAuthCacheTtlMs(raw: string | undefined = process.env.AUTH_CACHE_TTL_MS): number {
  if (typeof raw !== 'string') return 0;
  const value = raw.trim();
  if (!/^\d{1,6}$/.test(value)) return 0;
  const n = Number(value);
  return n <= AUTH_CACHE_MAX_TTL_MS ? n : 0;
}

/** Process-wide clear counter: every cache drops its entries when it moves. */
let generation = 0;

/**
 * Drop every cached sign-in check in this process, now. Called by the admin routes that change who
 * may sign in or with what role (routes/admin.ts). Other machines keep theirs for at most the TTL.
 */
export function invalidateStaffAuthCaches(): void {
  generation += 1;
}

function keyOf(token: string): string {
  return createHash('sha256').update(token, 'utf8').digest('hex');
}

/** Taken before the access check starts: the clear counter and the start time. */
export interface StaffAuthTicket {
  readonly generation: number;
  readonly startedAt: number;
}

interface Entry {
  readonly user: Readonly<AuthUser>;
  readonly sub: string;
  readonly sessionId: string;
  readonly expiresAt: number;
}

export interface StaffAuthCacheOptions {
  readonly ttlMs: number;
  readonly maxEntries?: number;
  /** Test seam; production uses Date.now. */
  readonly now?: () => number;
}

export class StaffAuthCache {
  readonly #map = new Map<string, Entry>();
  readonly #ttlMs: number;
  readonly #maxEntries: number;
  readonly #now: () => number;
  #generation = generation;

  constructor(options: StaffAuthCacheOptions) {
    const ttl = Number.isFinite(options.ttlMs) ? Math.floor(options.ttlMs) : 0;
    this.#ttlMs = Math.min(Math.max(ttl, 0), AUTH_CACHE_MAX_TTL_MS);
    this.#maxEntries = Math.max(1, Math.floor(options.maxEntries ?? AUTH_CACHE_MAX_ENTRIES));
    this.#now = options.now ?? Date.now;
  }

  /** Off when the TTL is 0: nothing is ever stored. */
  get enabled(): boolean {
    return this.#ttlMs > 0;
  }

  get size(): number {
    this.#sync();
    return this.#map.size;
  }

  /**
   * Take before the access check; pass to `store`. A clear in between makes the store a no-op, and
   * the entry's lifetime is counted from `startedAt`.
   */
  ticket(): StaffAuthTicket {
    return Object.freeze({ generation, startedAt: this.#now() });
  }

  /** A copy of the cached user for this token, or null. Never throws. */
  lookup(token: string, sub: string, sessionId: string): AuthUser | null {
    if (!this.enabled) return null;
    this.#sync();
    const key = keyOf(token);
    const entry = this.#map.get(key);
    if (!entry) return null;
    if (this.#now() >= entry.expiresAt || entry.sub !== sub || entry.sessionId !== sessionId) {
      this.#map.delete(key);
      return null;
    }
    // Least recently used order: a hit moves to the back.
    this.#map.delete(key);
    this.#map.set(key, entry);
    return { ...entry.user };
  }

  /** Store a complete, successful staff result (see the header for what is refused). Never throws. */
  store(token: string, claims: { sub: string; sessionId: string; expMs: number }, user: AuthUser, ticket: StaffAuthTicket): void {
    if (!this.enabled) return;
    if (!ticket || ticket.generation !== generation || !Number.isFinite(ticket.startedAt)) return;
    if (user.active !== true || user.shared === true || user.id !== claims.sub) return;
    this.#sync();
    const now = this.#now();
    const expiresAt = Math.min(Math.min(ticket.startedAt, now) + this.#ttlMs, claims.expMs);
    if (!(expiresAt > now)) return;
    const key = keyOf(token);
    this.#map.delete(key);
    this.#map.set(key, Object.freeze({ user: Object.freeze({ ...user }), sub: claims.sub, sessionId: claims.sessionId, expiresAt }));
    while (this.#map.size > this.#maxEntries) {
      const oldest = this.#map.keys().next().value;
      if (oldest === undefined) break;
      this.#map.delete(oldest);
    }
  }

  #sync(): void {
    if (this.#generation !== generation) {
      this.#map.clear();
      this.#generation = generation;
    }
  }
}
