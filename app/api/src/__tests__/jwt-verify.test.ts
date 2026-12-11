/**
 * M045 S7 (2B.1): local verification of a Supabase access token (lib/jwt-verify.ts).
 *
 * Keys are generated here for each run (never a real key); the key set is served by a fake fetch
 * that records every call, so the refetch bound, the timeout and the outage paths are measured, not
 * assumed. The clock is controlled.
 */

import { describe, it, expect, beforeEach } from 'vitest';
import { exportJWK, generateKeyPair, SignJWT, type JWK, type KeyLike } from 'jose';
import {
  createJwksKeySet,
  createLocalTokenVerifier,
  createSupabaseJwtVerifier,
  readAuthVerifyMode,
  type LocalTokenVerify,
} from '../lib/jwt-verify.js';

const BASE = 'https://test-project.supabase.co';
const ISSUER = `${BASE}/auth/v1`;
const JWKS_URL = new URL(`${BASE}/auth/v1/.well-known/jwks.json`);
const USER = '0a0a0a0a-1111-4111-8111-111111111111';
const SESSION = '5e5e5e5e-2222-4222-8222-222222222222';
const EMAIL = 'staff.person@dexity.com';
const T0 = Date.UTC(2026, 11, 11, 10, 0, 0);

interface TestKey { kid: string; privateKey: KeyLike; jwk: JWK }

async function makeKey(kid: string): Promise<TestKey> {
  const { publicKey, privateKey } = await generateKeyPair('ES256', { extractable: true });
  const jwk = { ...(await exportJWK(publicKey)), kid, alg: 'ES256', use: 'sig' };
  return { kid, privateKey, jwk };
}

let nowMs = T0;
const now = () => nowMs;
const sec = () => Math.floor(nowMs / 1000);

function claims(extra: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    iss: ISSUER,
    aud: 'authenticated',
    role: 'authenticated',
    sub: USER,
    session_id: SESSION,
    email: EMAIL,
    aal: 'aal1',
    is_anonymous: false,
    iat: sec(),
    exp: sec() + 3600,
    ...extra,
  };
}

async function sign(key: TestKey, body: Record<string, unknown> = claims(), header: Record<string, unknown> = {}): Promise<string> {
  return new SignJWT(body).setProtectedHeader({ alg: 'ES256', typ: 'JWT', kid: key.kid, ...header }).sign(key.privateKey);
}

function without(body: Record<string, unknown>, key: string): Record<string, unknown> {
  const copy = { ...body };
  delete copy[key];
  return copy;
}

const b64 = (o: unknown) => Buffer.from(JSON.stringify(o)).toString('base64url');

type Mode = 'ok' | 'down' | 'hang' | 'stall' | 'status500' | 'notjson' | 'huge' | 'badset' | 'empty' | 'private';

/** A fake key-set endpoint: serves `keys`, or fails the way `mode` says; records every call. */
function fakeJwks(initial: JWK[]) {
  const state = { keys: initial, mode: 'ok' as Mode, calls: [] as Array<{ url: string; init: RequestInit | undefined }> };
  const fetchImpl = (async (input: string | URL | Request, init?: RequestInit) => {
    state.calls.push({ url: String(input), init });
    switch (state.mode) {
      case 'down':
        throw new TypeError('fetch failed');
      case 'hang':
        return new Promise((_, reject) => init?.signal?.addEventListener('abort', () => reject(new Error('aborted'))));
      case 'stall':
        // Headers arrive, the body never ends (and ignores the abort signal).
        return new Response(new ReadableStream({ start(c) { c.enqueue(new TextEncoder().encode('{"keys":[')); } }), { status: 200 });
      case 'status500':
        return new Response('nope', { status: 500 });
      case 'notjson':
        return new Response('<html>', { status: 200 });
      case 'huge':
        return new Response(JSON.stringify({ keys: state.keys, pad: 'x'.repeat(70 * 1024) }), { status: 200 });
      case 'badset':
        return new Response(JSON.stringify({ keys: [{ kty: 'EC' }] }), { status: 200 });
      case 'empty':
        return new Response(JSON.stringify({ keys: [] }), { status: 200 });
      case 'private':
        // A key carrying a private part is never used.
        return new Response(JSON.stringify({ keys: state.keys.map((k) => ({ ...k, d: 'cHJpdmF0ZQ' })) }), { status: 200 });
      default:
        return new Response(JSON.stringify({ keys: state.keys }), { status: 200, headers: { 'content-type': 'application/json' } });
    }
  }) as typeof fetch;
  return { state, fetchImpl };
}

let A: TestKey;
let B: TestKey;
let OTHER: TestKey;

beforeEach(async () => {
  nowMs = T0;
  [A, B, OTHER] = await Promise.all([makeKey('kid-a'), makeKey('kid-b'), makeKey('kid-a')]);
});

function verifierWith(jwks: ReturnType<typeof fakeJwks>, opts: { timeoutMs?: number } = {}): { verify: LocalTokenVerify; keySet: ReturnType<typeof createJwksKeySet>; keyLookups: () => number } {
  const keySet = createJwksKeySet({ url: JWKS_URL, fetchImpl: jwks.fetchImpl, now, timeoutMs: opts.timeoutMs });
  let lookups = 0;
  const verify = createLocalTokenVerifier({
    issuer: ISSUER,
    now,
    getKey: (h, t) => { lookups += 1; return keySet.getKey(h, t); },
  });
  return { verify, keySet, keyLookups: () => lookups };
}

describe('AUTH_VERIFY_MODE', () => {
  it('is local only for the word local; everything else is remote (today)', () => {
    expect(readAuthVerifyMode(undefined)).toBe('remote');
    expect(readAuthVerifyMode('')).toBe('remote');
    expect(readAuthVerifyMode('remote')).toBe('remote');
    expect(readAuthVerifyMode('on')).toBe('remote');
    expect(readAuthVerifyMode('true')).toBe('remote');
    expect(readAuthVerifyMode('local')).toBe('local');
    expect(readAuthVerifyMode('  LOCAL ')).toBe('local');
  });

  it('the production builder accepts only a plain https Supabase origin', () => {
    expect(createSupabaseJwtVerifier('http://test-project.supabase.co')).toBeNull();
    expect(createSupabaseJwtVerifier('not a url')).toBeNull();
    expect(createSupabaseJwtVerifier('https://user:pw@test-project.supabase.co')).toBeNull();
    expect(createSupabaseJwtVerifier('https://test-project.supabase.co?x=1')).toBeNull();
    expect(typeof createSupabaseJwtVerifier('https://test-project.supabase.co/')).toBe('function');
  });
});

describe('local verification: what is accepted', () => {
  it('accepts a project-signed ES256 token and returns sub, session, email and exp', async () => {
    const jwks = fakeJwks([A.jwk]);
    const { verify } = verifierWith(jwks);
    const res = await verify(await sign(A));
    expect(res).toEqual({ kind: 'ok', claims: { sub: USER, sessionId: SESSION, email: EMAIL, expMs: (sec() + 3600) * 1000 } });
    expect(jwks.state.calls).toHaveLength(1);
    expect(jwks.state.calls[0].url).toBe(JWKS_URL.href);
    expect(jwks.state.calls[0].init?.redirect).toBe('error');
  });

  it('a token without an email is still a valid token (the caller then takes today\'s path)', async () => {
    const { verify } = verifierWith(fakeJwks([A.jwk]));
    const res = await verify(await sign(A, without(claims(), 'email')));
    expect(res).toMatchObject({ kind: 'ok', claims: { email: null } });
  });

  it('allows 5 s of clock skew on exp and iat, not more', async () => {
    const { verify } = verifierWith(fakeJwks([A.jwk]));
    expect((await verify(await sign(A, claims({ exp: sec() - 4 })))).kind).toBe('ok');
    expect((await verify(await sign(A, claims({ exp: sec() - 6 })))).kind).toBe('invalid');
    expect((await verify(await sign(A, claims({ iat: sec() + 4 })))).kind).toBe('ok');
    expect((await verify(await sign(A, claims({ iat: sec() + 6 })))).kind).toBe('invalid');
  });
});

describe('local verification: proven bad tokens are refused (each a 401, never a fallback)', () => {
  const cases: Array<[string, () => Promise<string>]> = [
    ['signed by another key under the same kid', () => sign(OTHER)],
    ['missing sub', () => sign(A, without(claims(), 'sub'))],
    ['sub not a UUID', () => sign(A, claims({ sub: 'user-001' }))],
    ['sub an upper-case UUID', () => sign(A, claims({ sub: USER.toUpperCase().replace('0A0A0A0A', 'ABABABAB') }))],
    ['expired', () => sign(A, claims({ exp: sec() - 3600, iat: sec() - 7200 }))],
    ['no exp', () => sign(A, without(claims(), 'exp'))],
    ['no iat', () => sign(A, without(claims(), 'iat'))],
    ['not yet valid (nbf in the future)', () => sign(A, claims({ nbf: sec() + 60 }))],
    ['issued in the future (iat)', () => sign(A, claims({ iat: sec() + 600 }))],
    ['an embedded jwk header naming the attacker key (signed by the attacker under our kid)', async () => {
      const attacker = await makeKey('kid-a');
      return sign(attacker, claims(), { jwk: attacker.jwk });
    }],
    ['a tampered payload', async () => {
      const [h, , s] = (await sign(A)).split('.');
      return `${h}.${b64(claims({ sub: '0b0b0b0b-1111-4111-8111-111111111111' }))}.${s}`;
    }],
    ['garbage', async () => 'not.a.jwt-at-all'],
  ];
  for (const [label, make] of cases) {
    it(label, async () => {
      const { verify } = verifierWith(fakeJwks([A.jwk]));
      expect(await verify(await make())).toEqual({ kind: 'invalid' });
    });
  }
});

describe('correctly signed, but claims the local check does not expect: the remote path decides', () => {
  // Reached only after the signature verified with this project's key: Supabase's own tokens. If
  // production ever issues another issuer form, staff fall back instead of being refused.
  const cases: Array<[string, () => Promise<string>, string]> = [
    ['another issuer', () => sign(A, claims({ iss: 'https://other.example/auth/v1' })), 'issuer'],
    ['the same project under another URL form', () => sign(A, claims({ iss: `${BASE}/auth/v1/` })), 'issuer'],
    ['no issuer', () => sign(A, without(claims(), 'iss')), 'issuer'],
    ['another audience', () => sign(A, claims({ aud: 'anon' })), 'audience'],
    ['no audience', () => sign(A, without(claims(), 'aud')), 'audience'],
    ['role anon', () => sign(A, claims({ role: 'anon' })), 'role'],
    ['role service_role', () => sign(A, claims({ role: 'service_role' })), 'role'],
    ['no role', () => sign(A, without(claims(), 'role')), 'role'],
    ['no session_id', () => sign(A, without(claims(), 'session_id')), 'session'],
    ['session_id not a UUID', () => sign(A, claims({ session_id: 'abc' })), 'session'],
    ['session_id not a string', () => sign(A, claims({ session_id: 42 })), 'session'],
  ];
  for (const [label, make, reason] of cases) {
    it(`${label}: unavailable (${reason})`, async () => {
      const { verify } = verifierWith(fakeJwks([A.jwk]));
      expect(await verify(await make())).toEqual({ kind: 'unavailable', reason });
    });
  }

  it('the same claims under a signature that does not verify stay refused (401)', async () => {
    const { verify } = verifierWith(fakeJwks([A.jwk]));
    for (const body of [claims({ iss: 'https://other.example/auth/v1' }), claims({ role: 'service_role' }), without(claims(), 'session_id')]) {
      expect(await verify(await sign(OTHER, body))).toEqual({ kind: 'invalid' });
    }
  });
});

describe('algorithm pinning: refused before any key lookup', () => {
  // Built from parts at run time: no key-shaped literal in this file.
  const secret = new TextEncoder().encode(['an', 'hs256', 'test', 'only', 'value', 'of', 'at', 'least', '32', 'bytes'].join('-'));
  const hs = (body: Record<string, unknown>, key: Uint8Array = secret) =>
    new SignJWT(body).setProtectedHeader({ alg: 'HS256', typ: 'JWT' }).sign(key);
  const cases: Array<[string, () => Promise<string>]> = [
    ['alg none', async () => `${b64({ alg: 'none', typ: 'JWT' })}.${b64(claims())}.`],
    ['alg none with a kid', async () => `${b64({ alg: 'none', typ: 'JWT', kid: 'kid-a' })}.${b64(claims())}.`],
    ['HS256 with every claim right', () => hs(claims())],
    ['HS256 shaped like the legacy service-role key', () => hs({ iss: 'supabase', ref: 'test-project', role: 'service_role', iat: sec(), exp: sec() + 3600 })],
    ['HS256 shaped like the legacy anon key', () => hs({ iss: 'supabase', ref: 'test-project', role: 'anon', iat: sec(), exp: sec() + 3600 })],
    ['HS256 signed with the public key as the secret (algorithm confusion)', () => hs(claims(), new TextEncoder().encode(JSON.stringify(A.jwk)))],
    ['RS256 header', async () => `${b64({ alg: 'RS256', typ: 'JWT', kid: 'kid-a' })}.${b64(claims())}.c2ln`],
    ['ES384 header', async () => `${b64({ alg: 'ES384', typ: 'JWT', kid: 'kid-a' })}.${b64(claims())}.c2ln`],
    ['lower-case es256', async () => `${b64({ alg: 'es256', typ: 'JWT', kid: 'kid-a' })}.${b64(claims())}.c2ln`],
  ];
  for (const [label, make] of cases) {
    it(label, async () => {
      const jwks = fakeJwks([A.jwk]);
      const { verify, keyLookups } = verifierWith(jwks);
      expect(await verify(await make())).toEqual({ kind: 'invalid' });
      expect(keyLookups()).toBe(0);
      expect(jwks.state.calls).toHaveLength(0);
    });
  }
});

describe('the key set: unknown kid, rotation and the refetch bound', () => {
  it('a kid unknown after one refetch goes to the remote path (never a 401); the jku header is never followed', async () => {
    const jwks = fakeJwks([A.jwk]);
    const { verify } = verifierWith(jwks);
    expect((await verify(await sign(A))).kind).toBe('ok');
    nowMs += 61_000;
    const stranger = await makeKey('kid-stranger');
    const token = await sign(stranger, claims(), { jku: 'https://attacker.example/jwks.json' });
    expect(await verify(token)).toEqual({ kind: 'unavailable', reason: 'unknown_kid' });
    expect(jwks.state.calls.map((c) => c.url)).toEqual([JWKS_URL.href, JWKS_URL.href]);
  });

  it('the first token of the process with an unknown kid goes to the remote path after the first fetch', async () => {
    const jwks = fakeJwks([A.jwk]);
    const { verify } = verifierWith(jwks);
    const stranger = await makeKey('kid-stranger');
    expect(await verify(await sign(stranger))).toEqual({ kind: 'unavailable', reason: 'unknown_kid' });
    expect(jwks.state.calls).toHaveLength(1);
  });

  it('rotation: two keys in the set both verify; a new kid is picked up on the next allowed refetch', async () => {
    const jwks = fakeJwks([A.jwk]);
    const { verify, keySet } = verifierWith(jwks);
    expect((await verify(await sign(A))).kind).toBe('ok');
    expect(keySet.fetchCount()).toBe(1);

    jwks.state.keys = [A.jwk, B.jwk];
    // Within 60 s of the last fetch: no refetch; the request goes to the remote path (not a 401).
    nowMs += 30_000;
    expect(await verify(await sign(B))).toEqual({ kind: 'unavailable', reason: 'unknown_kid' });
    expect(keySet.fetchCount()).toBe(1);
    // 60 s after the last fetch: one refetch, and the new key verifies.
    nowMs += 31_000;
    expect((await verify(await sign(B))).kind).toBe('ok');
    expect(keySet.fetchCount()).toBe(2);
    // Both keys of the set verify, without any further fetch.
    expect((await verify(await sign(A))).kind).toBe('ok');
    expect((await verify(await sign(B))).kind).toBe('ok');
    expect(keySet.fetchCount()).toBe(2);
  });

  it('no request can trigger unlimited fetches: 2,000 unknown kids over 20 minutes cause at most one fetch a minute', async () => {
    const jwks = fakeJwks([A.jwk]);
    const { verify, keySet } = verifierWith(jwks);
    const stranger = await makeKey('kid-stranger');
    const templates = await Promise.all([0, 1, 2, 3].map((i) => sign(stranger, claims(), { kid: `kid-random-${i}` })));
    const verdicts = new Set<string>();
    for (let i = 0; i < 2000; i += 1) {
      nowMs = T0 + i * 600; // 0.6 s apart: 20 minutes in all
      const results = await Promise.all([verify(templates[i % 4]), verify(templates[(i + 1) % 4])]);
      for (const r of results) verdicts.add(r.kind);
    }
    expect([...verdicts]).toEqual(['unavailable']);
    // 20 minutes: at most one fetch per started minute (+1 for the first).
    expect(keySet.fetchCount()).toBeLessThanOrEqual(21);
    expect(jwks.state.calls.every((c) => c.url === JWKS_URL.href)).toBe(true);
  });

  it('concurrent first requests share one fetch', async () => {
    const jwks = fakeJwks([A.jwk]);
    const { verify, keySet } = verifierWith(jwks);
    const token = await sign(A);
    const results = await Promise.all(Array.from({ length: 20 }, () => verify(token)));
    expect(results.every((r) => r.kind === 'ok')).toBe(true);
    expect(keySet.fetchCount()).toBe(1);
  });

  it('the set is refreshed after 10 minutes', async () => {
    const jwks = fakeJwks([A.jwk]);
    const { verify, keySet } = verifierWith(jwks);
    await verify(await sign(A));
    nowMs += 9 * 60_000;
    await verify(await sign(A));
    expect(keySet.fetchCount()).toBe(1);
    nowMs += 61_000;
    await verify(await sign(A));
    expect(keySet.fetchCount()).toBe(2);
  });
});

describe('the key set down or slow: the remote path decides, nothing is accepted unverified', () => {
  for (const mode of ['down', 'status500', 'notjson', 'huge', 'badset', 'empty', 'private'] as const) {
    it(`${mode}: unavailable (falls back), never ok`, async () => {
      const jwks = fakeJwks([A.jwk]);
      jwks.state.mode = mode;
      const { verify } = verifierWith(jwks);
      expect(await verify(await sign(A))).toEqual({ kind: 'unavailable', reason: 'key_set' });
    });
  }

  it('while the key set is down a signed token is not judged here (the remote path judges it); a header-refused one still is', async () => {
    const jwks = fakeJwks([A.jwk]);
    jwks.state.mode = 'down';
    const { verify } = verifierWith(jwks);
    // A well-formed ES256 token cannot be judged without the key: the remote path (getUser) judges it.
    expect(await verify(await sign(OTHER))).toEqual({ kind: 'unavailable', reason: 'key_set' });
    // A token refused by the header alone is still refused without any fetch.
    expect(await verify(`${b64({ alg: 'none' })}.${b64(claims())}.`)).toEqual({ kind: 'invalid' });
  });

  it('after a failed fetch, no new fetch for 10 s; then one retry', async () => {
    const jwks = fakeJwks([A.jwk]);
    jwks.state.mode = 'down';
    const { verify, keySet } = verifierWith(jwks);
    const token = await sign(A);
    await verify(token);
    nowMs += 5_000;
    expect(await verify(token)).toEqual({ kind: 'unavailable', reason: 'key_set' });
    expect(keySet.fetchCount()).toBe(1);
    jwks.state.mode = 'ok';
    nowMs += 6_000;
    expect((await verify(token)).kind).toBe('ok');
    expect(keySet.fetchCount()).toBe(2);
  });

  it('expired keys are not used after a failed refresh', async () => {
    const jwks = fakeJwks([A.jwk]);
    const { verify } = verifierWith(jwks);
    expect((await verify(await sign(A))).kind).toBe('ok');
    jwks.state.mode = 'down';
    nowMs += 11 * 60_000;
    expect(await verify(await sign(A))).toEqual({ kind: 'unavailable', reason: 'key_set' });
  });

  it('a fetch that never answers is abandoned at the deadline', async () => {
    const jwks = fakeJwks([A.jwk]);
    jwks.state.mode = 'hang';
    const { verify } = verifierWith(jwks, { timeoutMs: 50 });
    const t = performance.now();
    expect(await verify(await sign(A))).toEqual({ kind: 'unavailable', reason: 'key_set' });
    expect(performance.now() - t).toBeLessThan(1_000);
  });

  it('a body that never ends is abandoned at the deadline too (jose\'s own remote set would wait forever)', async () => {
    const jwks = fakeJwks([A.jwk]);
    jwks.state.mode = 'stall';
    const { verify } = verifierWith(jwks, { timeoutMs: 50 });
    const t = performance.now();
    expect(await verify(await sign(A))).toEqual({ kind: 'unavailable', reason: 'key_set' });
    expect(performance.now() - t).toBeLessThan(1_000);
  });

  it('the default deadline is 2 s and the default refetch cooldown 60 s', async () => {
    const { JWKS_DEFAULTS } = await import('../lib/jwt-verify.js');
    expect(JWKS_DEFAULTS).toEqual({ cacheMaxAgeMs: 600_000, unknownKidCooldownMs: 60_000, failureBackoffMs: 10_000, timeoutMs: 2_000, maxBytes: 65_536 });
  });

  it('a getKey that throws something unexpected is unavailable, never ok', async () => {
    const verify = createLocalTokenVerifier({ issuer: ISSUER, now, getKey: async () => { throw new Error('library bug'); } });
    expect(await verify(await sign(A))).toEqual({ kind: 'unavailable', reason: 'library' });
  });
});
