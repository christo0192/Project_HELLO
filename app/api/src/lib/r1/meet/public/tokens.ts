/** Private public-booking capabilities. No I/O at import; S05 alone mints manage tokens. */
import { createHmac, timingSafeEqual } from 'node:crypto';
import { r1MeetDerivedKey } from '../ticket.js';
import { normalizePublicEmail, normalizePublicPhone } from './normalize.js';
export { r1MeetManageTokenDigest } from './manage-token.js';

export const R1_MEET_GRID_DOMAIN = 'hello:r1:meet-grid:v1';
export const R1_MEET_THROTTLE_DOMAIN = 'hello:r1:meet-throttle:v1';
export const R1_MEET_GRID_PATTERN = /^g1\.[0-9]{13}\.[A-Za-z0-9_-]{43}$/;
export const R1_MEET_GRID_MIN_AGE_MS = 3000;
export const R1_MEET_GRID_MAX_AGE_MS = 1800000;

export function r1MeetPublicKeysConfigured(source?: NodeJS.ProcessEnv): boolean {
  return r1MeetDerivedKey(R1_MEET_GRID_DOMAIN, source) !== null;
}

export function mintR1MeetGridToken(nowMs: number, source?: NodeJS.ProcessEnv): string | null {
  const key = r1MeetDerivedKey(R1_MEET_GRID_DOMAIN, source);
  if (!key || !Number.isSafeInteger(nowMs) || !/^[0-9]{13}$/.test(String(nowMs))) return null;
  const text = `g1.${nowMs}`;
  return `${text}.${createHmac('sha256', key).update(text).digest('base64url')}`;
}

export type R1MeetGridTokenAnswer = 'ok' | 'invalid_request' | 'not_found' | 'slot_unavailable' | 'temporarily_unavailable';
/**
 * A token the page cannot have made (not the pattern, a non-canonical MAC) is `invalid_request`. A
 * well-formed token this server cannot verify (a wrong MAC after a key rotation, or an issue time
 * ahead of this machine's clock) is `slot_unavailable`, like an expired one: the page reloads the
 * grid and gets a token it can verify (S06 fix round, S06-WEB-3).
 */
export function verifyR1MeetGridToken(token: string, nowMs: number, source?: NodeJS.ProcessEnv): R1MeetGridTokenAnswer {
  const key = r1MeetDerivedKey(R1_MEET_GRID_DOMAIN, source);
  if (!key) return 'temporarily_unavailable';
  if (typeof token !== 'string' || !R1_MEET_GRID_PATTERN.test(token) || !Number.isSafeInteger(nowMs)) return 'invalid_request';
  const [, issued, mac] = token.split('.');
  const decoded = Buffer.from(mac!, 'base64url');
  if (decoded.length !== 32 || decoded.toString('base64url') !== mac) return 'invalid_request';
  const expected = createHmac('sha256', key).update(`g1.${issued}`).digest();
  if (!timingSafeEqual(decoded, expected)) return 'slot_unavailable';
  const age = nowMs - Number(issued);
  if (age < 0) return 'slot_unavailable';
  if (age < R1_MEET_GRID_MIN_AGE_MS) return 'not_found';
  return age > R1_MEET_GRID_MAX_AGE_MS ? 'slot_unavailable' : 'ok';
}

/**
 * `ip` is the lookup bucket of POST /book; `manage_ip` (the four manage routes) and `read_ip` (the two
 * GETs, spent only when the answer is not cached) are separate per-IP buckets with their own counts.
 */
export type R1MeetThrottleBucket = 'ip' | 'email' | 'phone' | 'global' | 'manage' | 'manage_ip' | 'read_ip';
/** Per-hour limits of the S06 fix round buckets (section 9). */
export const R1_MEET_MANAGE_IP_LIMIT = 30;
export const R1_MEET_READ_IP_LIMIT = 120;
export interface R1MeetThrottleEntry { readonly key: string; readonly limit: number; readonly bucket: R1MeetThrottleBucket }
export function r1MeetThrottleDigest(bucket: R1MeetThrottleBucket, value: string, source?: NodeJS.ProcessEnv): string | null {
  const key = r1MeetDerivedKey(R1_MEET_THROTTLE_DOMAIN, source);
  if (!key || typeof value !== 'string') return null;
  let normalized: string | null;
  switch (bucket) {
    case 'email': normalized = normalizePublicEmail(value); break;
    case 'phone': normalized = normalizePublicPhone(value); break;
    case 'ip': case 'manage_ip': case 'read_ip': normalized = value.length > 0 && value.length <= 128 && !/\s/.test(value) ? value : null; break;
    case 'global': normalized = value === 'lookup' || value === 'book' ? value : null; break;
    case 'manage': normalized = /^[a-f0-9]{64}$/.test(value) ? value : null; break;
    default: return null;
  }
  return normalized === null ? null : createHmac('sha256', key).update(`${bucket}:${normalized}`).digest('hex');
}

/** Unique normalized buckets; invalid lexical email/phone simply have no identifier bucket. */
export function r1MeetLookupThrottleKeys(input: { ip: string; email: string | null; phone: string | null }, source?: NodeJS.ProcessEnv): readonly R1MeetThrottleEntry[] | null {
  if (!r1MeetPublicKeysConfigured(source)) return null;
  const entries: R1MeetThrottleEntry[] = [];
  for (const [bucket, value, limit] of [['ip', input.ip, 20], ['email', input.email, 5], ['phone', input.phone, 5], ['global', 'lookup', 300]] as const) {
    const key = value === null ? null : r1MeetThrottleDigest(bucket, value, source);
    if (key !== null && !entries.some((entry) => entry.key === key)) entries.push(Object.freeze({ bucket, key, limit }));
  }
  return Object.freeze(entries);
}
