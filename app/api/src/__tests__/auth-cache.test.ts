/**
 * M045 S7 (2B.2): the cache of a complete, successful staff sign-in check (lib/auth-cache.ts).
 * Controlled clock; synthetic users and tokens only.
 */

import { describe, it, expect, beforeEach } from 'vitest';
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  AUTH_CACHE_MAX_ENTRIES,
  AUTH_CACHE_MAX_TTL_MS,
  StaffAuthCache,
  invalidateStaffAuthCaches,
  readAuthCacheTtlMs,
} from '../lib/auth-cache.js';
import type { AuthUser } from '../lib/auth.js';

const T0 = Date.UTC(2026, 11, 11, 10, 0, 0);
let nowMs = T0;
const now = () => nowMs;

const USER_A = '0a0a0a0a-1111-4111-8111-111111111111';
const USER_B = '0b0b0b0b-1111-4111-8111-111111111111';
const SESSION_A = '5e5e5e5e-2222-4222-8222-222222222222';
const SESSION_B = '5f5f5f5f-2222-4222-8222-222222222222';

function user(id: string, extra: Partial<AuthUser> = {}): AuthUser {
  return { id, email: `${id.slice(0, 4)}@dexity.com`, aal: 'aal1', active: true, appRole: 'admin', orgId: null, emailVerified: true, ...extra };
}
const claimsFor = (sub: string, sessionId: string, expMs = T0 + 3_600_000) => ({ sub, sessionId, expMs });

beforeEach(() => {
  nowMs = T0;
});

describe('AUTH_CACHE_TTL_MS', () => {
  it('is an integer 0..60000; anything else is 0 (off)', () => {
    expect(readAuthCacheTtlMs(undefined)).toBe(0);
    expect(readAuthCacheTtlMs('')).toBe(0);
    expect(readAuthCacheTtlMs('0')).toBe(0);
    expect(readAuthCacheTtlMs('60000')).toBe(60_000);
    expect(readAuthCacheTtlMs(' 30000 ')).toBe(30_000);
    expect(readAuthCacheTtlMs('60001')).toBe(0);
    expect(readAuthCacheTtlMs('600000')).toBe(0);
    expect(readAuthCacheTtlMs('-1')).toBe(0);
    expect(readAuthCacheTtlMs('1e4')).toBe(0);
    expect(readAuthCacheTtlMs('60s')).toBe(0);
    expect(AUTH_CACHE_MAX_TTL_MS).toBe(60_000);
    expect(AUTH_CACHE_MAX_ENTRIES).toBe(5_000);
  });

  it('a TTL of 0 stores nothing', () => {
    const cache = new StaffAuthCache({ ttlMs: 0, now });
    expect(cache.enabled).toBe(false);
    cache.store('tok-a', claimsFor(USER_A, SESSION_A), user(USER_A), cache.ticket());
    expect(cache.size).toBe(0);
    expect(cache.lookup('tok-a', USER_A, SESSION_A)).toBeNull();
  });

  it('a TTL above 60 s given in code is clamped to 60 s', () => {
    const cache = new StaffAuthCache({ ttlMs: 10 * 60_000, now });
    cache.store('tok-a', claimsFor(USER_A, SESSION_A), user(USER_A), cache.ticket());
    nowMs += 60_000;
    expect(cache.lookup('tok-a', USER_A, SESSION_A)).toBeNull();
  });
});

describe('hit, miss and expiry', () => {
  it('a stored success answers the same token, user and session, as a copy', () => {
    const cache = new StaffAuthCache({ ttlMs: 60_000, now });
    expect(cache.lookup('tok-a', USER_A, SESSION_A)).toBeNull();
    cache.store('tok-a', claimsFor(USER_A, SESSION_A), user(USER_A), cache.ticket());
    const hit = cache.lookup('tok-a', USER_A, SESSION_A);
    expect(hit).toEqual(user(USER_A));
    hit!.appRole = 'viewer';
    expect(cache.lookup('tok-a', USER_A, SESSION_A)?.appRole).toBe('admin');
  });

  it('expires at the TTL', () => {
    const cache = new StaffAuthCache({ ttlMs: 60_000, now });
    cache.store('tok-a', claimsFor(USER_A, SESSION_A), user(USER_A), cache.ticket());
    nowMs = T0 + 59_999;
    expect(cache.lookup('tok-a', USER_A, SESSION_A)).not.toBeNull();
    nowMs = T0 + 60_000;
    expect(cache.lookup('tok-a', USER_A, SESSION_A)).toBeNull();
    expect(cache.size).toBe(0);
  });

  it('expires at the token\'s exp when that comes first', () => {
    const cache = new StaffAuthCache({ ttlMs: 60_000, now });
    cache.store('tok-a', claimsFor(USER_A, SESSION_A, T0 + 10_000), user(USER_A), cache.ticket());
    nowMs = T0 + 9_999;
    expect(cache.lookup('tok-a', USER_A, SESSION_A)).not.toBeNull();
    nowMs = T0 + 10_000;
    expect(cache.lookup('tok-a', USER_A, SESSION_A)).toBeNull();
  });

  it('the lifetime counts from when the check STARTED, so a slow check never stretches it', () => {
    const cache = new StaffAuthCache({ ttlMs: 60_000, now });
    const ticket = cache.ticket(); // taken at T0, before the check
    nowMs = T0 + 1_400; // the check took 1.4 s
    cache.store('tok-a', claimsFor(USER_A, SESSION_A), user(USER_A), ticket);
    nowMs = T0 + 59_999;
    expect(cache.lookup('tok-a', USER_A, SESSION_A)).not.toBeNull();
    nowMs = T0 + 60_000; // 60 s after the check started, not after it answered
    expect(cache.lookup('tok-a', USER_A, SESSION_A)).toBeNull();
  });

  it('an already-expired token is not stored', () => {
    const cache = new StaffAuthCache({ ttlMs: 60_000, now });
    cache.store('tok-a', claimsFor(USER_A, SESSION_A, T0 - 1), user(USER_A), cache.ticket());
    expect(cache.size).toBe(0);
  });
});

describe('what is never stored or answered', () => {
  it('no negative caching: inactive users and shared viewers are refused', () => {
    const cache = new StaffAuthCache({ ttlMs: 60_000, now });
    cache.store('tok-a', claimsFor(USER_A, SESSION_A), user(USER_A, { active: false }), cache.ticket());
    cache.store('tok-b', claimsFor(USER_B, SESSION_B), user(USER_B, { shared: true, appRole: 'viewer' }), cache.ticket());
    expect(cache.size).toBe(0);
  });

  it('a user whose id is not the token\'s sub is refused', () => {
    const cache = new StaffAuthCache({ ttlMs: 60_000, now });
    cache.store('tok-a', claimsFor(USER_A, SESSION_A), user(USER_B), cache.ticket());
    expect(cache.size).toBe(0);
  });

  it('one user\'s entry never answers another token, another user or another session', () => {
    const cache = new StaffAuthCache({ ttlMs: 60_000, now });
    cache.store('tok-a', claimsFor(USER_A, SESSION_A), user(USER_A), cache.ticket());
    expect(cache.lookup('tok-b', USER_B, SESSION_B)).toBeNull();
    expect(cache.lookup('tok-a2', USER_A, SESSION_A)).toBeNull(); // same user, another token
    expect(cache.lookup('tok-a', USER_B, SESSION_A)).toBeNull(); // same token, another verified sub
    // A mismatch drops the entry outright.
    expect(cache.lookup('tok-a', USER_A, SESSION_A)).toBeNull();
  });

  it('the token is never a key: the map holds SHA-256 digests only, and nothing exposes them', () => {
    const cache = new StaffAuthCache({ ttlMs: 60_000, now });
    // Token-shaped, built at run time from parts (no token-shaped literal in this file).
    const part = (o: unknown) => Buffer.from(JSON.stringify(o)).toString('base64url');
    const token = [part({ alg: 'ES256' }), part({ sub: USER_A }), ['sig', 'nature', 'bytes'].join('')].join('.');
    cache.store(token, claimsFor(USER_A, SESSION_A), user(USER_A), cache.ticket());
    // Private fields: no own enumerable state, and JSON shows nothing.
    expect(Object.keys(cache)).toEqual([]);
    expect(JSON.stringify(cache)).toBe('{}');
    const source = readFileSync(path.join(path.dirname(fileURLToPath(import.meta.url)), '../lib/auth-cache.ts'), 'utf8');
    expect(source).toContain("createHash('sha256').update(token, 'utf8').digest('hex')");
    expect(source).not.toMatch(/console\.|logger|log\(/);
    expect(createHash('sha256').update(token).digest('hex')).toHaveLength(64);
  });
});

describe('the LRU bound', () => {
  it('keeps at most maxEntries, dropping the least recently used', () => {
    const cache = new StaffAuthCache({ ttlMs: 60_000, maxEntries: 3, now });
    const ids = ['01', '02', '03', '04'].map((n) => `0a0a0a${n}-1111-4111-8111-111111111111`);
    for (const id of ids.slice(0, 3)) cache.store(`tok-${id}`, claimsFor(id, SESSION_A), user(id), cache.ticket());
    // Touch the first: the second is now the least recently used.
    expect(cache.lookup(`tok-${ids[0]}`, ids[0], SESSION_A)).not.toBeNull();
    cache.store(`tok-${ids[3]}`, claimsFor(ids[3], SESSION_A), user(ids[3]), cache.ticket());
    expect(cache.size).toBe(3);
    expect(cache.lookup(`tok-${ids[1]}`, ids[1], SESSION_A)).toBeNull();
    expect(cache.lookup(`tok-${ids[0]}`, ids[0], SESSION_A)).not.toBeNull();
    expect(cache.lookup(`tok-${ids[2]}`, ids[2], SESSION_A)).not.toBeNull();
    expect(cache.lookup(`tok-${ids[3]}`, ids[3], SESSION_A)).not.toBeNull();
  });

  it('the default bound is 5,000', () => {
    const cache = new StaffAuthCache({ ttlMs: 60_000, now });
    for (let i = 0; i < 5_100; i += 1) {
      const id = `0a0a0a0a-1111-4111-8111-${String(i).padStart(12, '0')}`;
      cache.store(`tok-${i}`, claimsFor(id, SESSION_A), user(id), cache.ticket());
    }
    expect(cache.size).toBe(5_000);
  });
});

describe('clearing', () => {
  it('invalidateStaffAuthCaches drops every entry of every cache', () => {
    const one = new StaffAuthCache({ ttlMs: 60_000, now });
    const two = new StaffAuthCache({ ttlMs: 60_000, now });
    one.store('tok-a', claimsFor(USER_A, SESSION_A), user(USER_A), one.ticket());
    two.store('tok-b', claimsFor(USER_B, SESSION_B), user(USER_B), two.ticket());
    invalidateStaffAuthCaches();
    expect(one.lookup('tok-a', USER_A, SESSION_A)).toBeNull();
    expect(two.lookup('tok-b', USER_B, SESSION_B)).toBeNull();
    expect(one.size + two.size).toBe(0);
  });

  it('a check that started before a clear cannot store its answer after it', () => {
    const cache = new StaffAuthCache({ ttlMs: 60_000, now });
    const ticket = cache.ticket();
    invalidateStaffAuthCaches(); // the admin's edit lands while the check is in flight
    cache.store('tok-a', claimsFor(USER_A, SESSION_A), user(USER_A), ticket);
    expect(cache.size).toBe(0);
    cache.store('tok-a', claimsFor(USER_A, SESSION_A), user(USER_A), cache.ticket());
    expect(cache.size).toBe(1);
  });
});
