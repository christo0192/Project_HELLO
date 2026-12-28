import { createHmac } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import { r1MeetDerivedKey, r1MeetTicketDigest } from '../lib/r1/meet/ticket.js';
import { r1MeetManageTokenDigest, R1_MEET_MANAGE_DOMAIN } from '../lib/r1/meet/public/manage-token.js';
import { mintR1MeetGridToken, verifyR1MeetGridToken, r1MeetPublicKeysConfigured, r1MeetThrottleDigest,
  r1MeetLookupThrottleKeys, R1_MEET_GRID_DOMAIN, R1_MEET_THROTTLE_DOMAIN } from '../lib/r1/meet/public/tokens.js';

const source = { ['WORKER_CONTEXT_SECRET']: 'tokens-' + 's'.repeat(40) };
const epoch = Date.parse('2030-01-01T03:00:00Z');
describe('public grid capability', () => {
  it.each([[0, 'not_found'], [2999, 'not_found'], [3000, 'ok'], [1800000, 'ok'], [1800001, 'slot_unavailable'], [-1, 'slot_unavailable']] as const)('age %i -> %s', (age, expected) => {
    const token = mintR1MeetGridToken(epoch, source)!;
    expect(token).toMatch(/^g1\.[0-9]{13}\.[A-Za-z0-9_-]{43}$/);
    expect(verifyR1MeetGridToken(token, epoch + age, source)).toBe(expected);
  });
  it.each([{}, { ['WORKER_CONTEXT_SECRET']: 's'.repeat(31) }])('missing or short secret fails before hashing', (env) => {
    expect(r1MeetPublicKeysConfigured(env)).toBe(false);
    expect(mintR1MeetGridToken(epoch, env)).toBeNull();
    expect(verifyR1MeetGridToken('bad', epoch, env)).toBe('temporarily_unavailable');
    expect(r1MeetThrottleDigest('global', 'lookup', env)).toBeNull();
    expect(r1MeetLookupThrottleKeys({ ip: '192.0.2.4', email: null, phone: null }, env)).toBeNull();
  });
  it('rejects noncanonical encodings, unsupported syntax and clocks; a well-formed unverifiable token reloads the grid', () => {
    const token = mintR1MeetGridToken(epoch, source)!;
    for (const value of ['', [], null, token + '=', token.replace('g1.', 'g2.'), token.replace(/.$/, '!'), token.slice(0, -1)]) {
      expect(verifyR1MeetGridToken(value as string, epoch + 3000, source)).toBe('invalid_request');
    }
    // S06-WEB-3: a wrong MAC (another time under this key, a flipped MAC character) cannot be fixed by
    // the person, so it answers like an expired grid: 409 slot_unavailable, and the page reloads.
    const at = token.length - 10;
    const flipped = token.slice(0, at) + (token[at] === 'A' ? 'B' : 'A') + token.slice(at + 1);
    for (const value of [token.replace(String(epoch), String(epoch + 1)), flipped]) {
      expect(verifyR1MeetGridToken(value, epoch + 3000, source)).toBe('slot_unavailable');
    }
    const text = `g1.${epoch}`;
    const mac = createHmac('sha256', r1MeetDerivedKey(R1_MEET_GRID_DOMAIN, source)!).update(text).digest('base64url');
    const alphabet = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_';
    const noncanonical = mac.slice(0, -1) + alphabet[alphabet.indexOf(mac.at(-1)!) + 1];
    expect(Buffer.from(noncanonical, 'base64url')).toEqual(Buffer.from(mac, 'base64url'));
    expect(verifyR1MeetGridToken(`${text}.${noncanonical}`, epoch + 3000, source)).toBe('invalid_request');
    expect(verifyR1MeetGridToken(token, NaN, source)).toBe('invalid_request');
    for (const bad of [0, -1, NaN, Infinity, epoch + 0.1]) expect(mintR1MeetGridToken(bad, source)).toBeNull();
  });
  it('keeps bridge, manage, grid and throttle in separate HMAC domains', () => {
    const domains = [R1_MEET_GRID_DOMAIN, R1_MEET_THROTTLE_DOMAIN, R1_MEET_MANAGE_DOMAIN, 'hello:r1:meet-bridge:v1'];
    expect(new Set(domains.map((d) => r1MeetDerivedKey(d, source)!.toString('hex'))).size).toBe(4);
    const token = Buffer.alloc(32, 7).toString('base64url');
    expect(r1MeetManageTokenDigest(token, source)).not.toBe(r1MeetTicketDigest(token, source));
    expect(verifyR1MeetGridToken(mintR1MeetGridToken(epoch, source)!, epoch + 3000, { ['WORKER_CONTEXT_SECRET']: 'other-' + 'x'.repeat(40) })).toBe('slot_unavailable');
  });
});
describe('durable throttle identifiers', () => {
  it('normalizes identifier digests without folding aliases, preserves the best-effort IP and always includes global', () => {
    const normalized = r1MeetThrottleDigest('email', ' Person@Example.invalid ', source);
    expect(normalized).toBe(r1MeetThrottleDigest('email', 'person@example.invalid', source));
    expect(normalized).not.toBe(r1MeetThrottleDigest('email', 'person+tag@example.invalid', source));
    expect(r1MeetThrottleDigest('phone', '98765 43210', source)).toBe(r1MeetThrottleDigest('phone', '+919876543210', source));
    const keys = r1MeetLookupThrottleKeys({ ip: '::ffff:192.0.2.4', email: ' Person@Example.invalid ', phone: '98765 43210' }, source)!;
    expect(keys.map((k) => [k.bucket, k.limit])).toEqual([['ip', 20], ['email', 5], ['phone', 5], ['global', 300]]);
    expect(new Set(keys.map((k) => k.key)).size).toBe(keys.length);
    expect(keys.every((k) => /^[0-9a-f]{64}$/.test(k.key))).toBe(true);
    expect(Object.isFrozen(keys)).toBe(true);
    expect(r1MeetLookupThrottleKeys({ ip: '', email: 'invalid', phone: 'invalid' }, source)!.map((k) => k.bucket)).toEqual(['global']);
  });
  it('separates bucket domains and refuses unbounded/invalid identifiers', () => {
    expect(r1MeetThrottleDigest('global', 'lookup', source)).not.toBe(r1MeetThrottleDigest('global', 'book', source));
    const digest = r1MeetManageTokenDigest(Buffer.alloc(32, 9).toString('base64url'), source)!;
    expect(r1MeetThrottleDigest('manage', digest, source)).not.toBe(digest);
    expect(r1MeetThrottleDigest('ip', digest, source)).not.toBe(r1MeetThrottleDigest('manage', digest, source));
    // The S06 fix round's per-IP buckets: each its own count, never the lookup ip bucket's.
    const ips = (['ip', 'manage_ip', 'read_ip'] as const).map((bucket) => r1MeetThrottleDigest(bucket, '192.0.2.4', source));
    expect(new Set(ips).size).toBe(3);
    expect(ips.every((key) => key !== null && /^[0-9a-f]{64}$/.test(key))).toBe(true);
    for (const bucket of ['manage_ip', 'read_ip'] as const) {
      expect(r1MeetThrottleDigest(bucket, 'x'.repeat(129), source)).toBeNull();
      expect(r1MeetThrottleDigest(bucket, '', source)).toBeNull();
    }
    for (const [bucket, value] of [['email', 'x'.repeat(2048)], ['phone', '9'.repeat(100)], ['global', 'other'], ['global', 'lookup_far'], ['manage', 'x'.repeat(64)], ['ip', 'x'.repeat(129)], ['ip', 'two ips']] as const) {
      expect(r1MeetThrottleDigest(bucket, value, source)).toBeNull();
    }
  });
});
