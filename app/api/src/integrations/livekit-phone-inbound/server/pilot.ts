/**
 * livekit-phone-inbound/server/pilot.ts: who may reach the bot during the pilot.
 *
 * Read into memory every 30 seconds, so the answer path never waits for it. A failed read keeps the last
 * good list, but a list older than five minutes counts as empty: someone taken off it must not get through
 * because the database is unreachable. Digests are compared, never logged.
 */
import { createHash } from 'node:crypto';

export const PILOT_MAX_AGE_MS = 5 * 60_000;

/**
 * The digest the database stores: SHA-256, lower-case hex, of `+91` and the ten digits. Give it the number as
 * the call-back route's normaliser returns it (`91…` and `+91…` both become `+91…`); anything else is null.
 */
export function callerDigest(from: string | null): string | null {
  return from !== null && /^\+91[6-9][0-9]{9}$/.test(from)
    ? createHash('sha256').update(from, 'utf8').digest('hex') : null;
}

export interface PilotList {
  digests(): readonly string[];
  /** Milliseconds since the last good read, null before the first. */
  ageMs(): number | null;
  /** One read. Never rejects; false when it failed. */
  refresh(): Promise<boolean>;
}

export function createPilotList(read: () => Promise<string[]>, now: () => number): PilotList {
  let list: readonly string[] = [];
  let readAt: number | null = null;
  return {
    digests: () => (readAt !== null && now() - readAt <= PILOT_MAX_AGE_MS ? list : []),
    ageMs: () => (readAt === null ? null : Math.max(0, now() - readAt)),
    async refresh() {
      // The age counts from when the question was asked, not from when a slow answer came.
      const asked = now();
      try {
        list = Object.freeze([...await read()]);
        readAt = asked;
        return true;
      } catch {
        return false;
      }
    },
  };
}
