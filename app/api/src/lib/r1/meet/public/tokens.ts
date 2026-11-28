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
export function verifyR1MeetGridToken(token: string, nowMs: number, source?: NodeJS.ProcessEnv): R1MeetGridTokenAnswer {
  const key = r1MeetDerivedKey(R1_MEET_GRID_DOMAIN, source);
  if (!key) return 'temporarily_unavailable';
  if (typeof token !== 'string' || !R1_MEET_GRID_PATTERN.test(token) || !Number.isSafeInteger(nowMs)) return 'invalid_request';
  const [, issued, mac] = token.split('.');
  const decoded = Buffer.from(mac!, 'base64url');
  if (decoded.length !== 32 || decoded.toString('base64url') !== mac) return 'invalid_request';
  const expected = createHmac('sha256', key).update(`g1.${issued}`).digest();
  if (!timingSafeEqual(decoded, expected)) return 'invalid_request';
  const age = nowMs - Number(issued);
  if (age < 0) return 'invalid_request';
  if (age < R1_MEET_GRID_MIN_AGE_MS) return 'not_found';
  return age > R1_MEET_GRID_MAX_AGE_MS ? 'slot_unavailable' : 'ok';
}

export type R1MeetThrottleBucket = 'ip' | 'email' | 'phone' | 'global' | 'manage';
export interface R1MeetThrottleEntry { readonly key: string; readonly limit: number; readonly bucket: R1MeetThrottleBucket }
export function r1MeetThrottleDigest(bucket: R1MeetThrottleBucket, value: string, source?: NodeJS.ProcessEnv): string | null {
  const key = r1MeetDerivedKey(R1_MEET_THROTTLE_DOMAIN, source);
  if (!key || typeof value !== 'string') return null;
  let normalized: string | null;
  switch (bucket) {
    case 'email': normalized = normalizePublicEmail(value); break;
    case 'phone': normalized = normalizePublicPhone(value); break;
    case 'ip': normalized = value.length > 0 && value.length <= 128 && !/\s/.test(value) ? value : null; break;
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
