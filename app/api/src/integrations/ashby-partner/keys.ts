/**
 * ashby-partner/keys.ts — partner API key format, minting and hashing.
 *
 * A key handed to a customer is `hlp_<key_id>_<secret>`:
 *   key_id  12 characters of lowercase base32 (`a-z`, `2-7`), public, indexed;
 *   secret  32 CSPRNG bytes as base64url (43 characters).
 * Only `key_id` and the SHA-256 of the secret are ever stored
 * (`partner_api_keys`). SHA-256 rather than a slow KDF is right here: the secret
 * is 256 random bits, so there is nothing to brute-force.
 *
 * The plaintext key exists only in the return value of `mintPartnerApiKey`,
 * which the operator script prints once. It must never be logged, stored,
 * audited or put in an error.
 */

import { createHash, randomBytes, timingSafeEqual } from 'node:crypto';

export const PARTNER_KEY_PREFIX = 'hlp_';
const BASE32 = 'abcdefghijklmnopqrstuvwxyz234567';
const KEY_ID_LENGTH = 12;
const SECRET_BYTES = 32;
/** `hlp_` + 12 + `_` + 43. */
const KEY_RE = /^hlp_([a-z2-7]{12})_([A-Za-z0-9_-]{43})$/;

export interface MintedPartnerKey {
  keyId: string;
  /** The full key for the customer. Show once; never store or log. */
  plaintext: string;
  secretSha256: string;
}

export interface ParsedPartnerKey {
  keyId: string;
  secret: string;
}

/** A fresh public key id: 12 base32 characters (60 bits; 256 % 32 = 0, so unbiased). */
export function mintKeyId(random: (n: number) => Buffer = randomBytes): string {
  const bytes = random(KEY_ID_LENGTH);
  let out = '';
  for (let i = 0; i < KEY_ID_LENGTH; i += 1) out += BASE32[bytes[i]! % 32];
  return out;
}

export function hashPartnerSecret(secret: string): string {
  return createHash('sha256').update(secret, 'utf8').digest('hex');
}

export function mintPartnerApiKey(random: (n: number) => Buffer = randomBytes): MintedPartnerKey {
  const keyId = mintKeyId(random);
  const secret = random(SECRET_BYTES).toString('base64url');
  return { keyId, plaintext: `${PARTNER_KEY_PREFIX}${keyId}_${secret}`, secretSha256: hashPartnerSecret(secret) };
}

/** Null for anything that is not exactly the key shape. */
export function parsePartnerApiKey(value: string): ParsedPartnerKey | null {
  const match = KEY_RE.exec(value);
  if (!match) return null;
  return { keyId: match[1]!, secret: match[2]! };
}

/** A fixed digest compared against when the key id is unknown, so that path costs the same. */
const UNKNOWN_KEY_DIGEST = Buffer.from(hashPartnerSecret('ashby-partner-unknown-key'), 'hex');

/**
 * Constant-time check of a presented secret against a stored hex digest. Always
 * hashes the secret and always runs one `timingSafeEqual` of 32 bytes, whether
 * or not a digest was found.
 */
export function partnerSecretMatches(secret: string, storedHex: string | null | undefined): boolean {
  const presented = Buffer.from(hashPartnerSecret(secret), 'hex');
  const known = typeof storedHex === 'string' && /^[a-f0-9]{64}$/.test(storedHex);
  const stored = known ? Buffer.from(storedHex, 'hex') : UNKNOWN_KEY_DIGEST;
  const equal = timingSafeEqual(presented, stored);
  return known && equal;
}
