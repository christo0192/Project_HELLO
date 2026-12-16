/**
 * ashby-partner/secrets.ts — a customer's Ashby API key at rest (M042 part B, S6; design 5.5).
 *
 * FORMAT. `v1.<keyid>.<iv>.<tag>.<ciphertext>`: AES-256-GCM, a fresh 96-bit random IV per seal
 * (16 base64url characters), the 128-bit tag (22), the ciphertext (base64url, no padding). The key id
 * is the first 8 hex of sha256(sealing key), so a stored value says which key sealed it. The AAD is
 * `hiku:ashby-key:v1|<connection id>`: a ciphertext copied onto another connection's row does not open.
 * The shape matches the CHECK on `partner_connections.ashby_key_ciphertext` (0166).
 *
 * KEYS. `ASHBY_PARTNER_SECRET_KEY` seals; `ASHBY_PARTNER_SECRET_KEY_PREVIOUS` (during a rotation) still
 * opens what it sealed. `resealAshbyKey` moves a value from the previous key to the current one
 * (operator command `rekey-ashby-keys`).
 *
 * Pure: no I/O, no logging. A failure is a closed code, never the key, the ciphertext or a crypto
 * message. The opened key lives only in the caller's local variable for one request.
 */

import { createCipheriv, createDecipheriv, createHash, randomBytes } from 'node:crypto';

const VERSION = 'v1';
const AAD_PREFIX = 'hiku:ashby-key:v1|';
const IV_BYTES = 12;
const TAG_BYTES = 16;
const SEALED_PATTERN = /^v1\.([a-f0-9]{8})\.([A-Za-z0-9_-]{16})\.([A-Za-z0-9_-]{22})\.([A-Za-z0-9_-]{8,})$/;
/** The CHECK on the column allows at most 1460 characters. */
export const SEALED_MAX_LENGTH = 1460;
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

/**
 * What an Ashby API key may look like before it is sealed: printable ASCII without spaces and without
 * a colon (it becomes the Basic-auth user name), 16 to 512 characters. Ashby does not document the
 * key's shape, so this only refuses what cannot work.
 */
export function isUsableAshbyKey(key: string): boolean {
  return key.length >= 16 && key.length <= 512 && /^[\x21-\x39\x3b-\x7e]+$/.test(key);
}

/** First 8 hex of sha256(Ashby key): what the operator and the audit see, never the key. */
export function ashbyKeyFingerprint(key: string): string {
  return createHash('sha256').update(key, 'utf8').digest('hex').slice(0, 8);
}

/** First 8 hex of sha256(sealing key). */
export function sealingKeyId(sealingKey: Buffer): string {
  return createHash('sha256').update(sealingKey).digest('hex').slice(0, 8);
}

function aad(connectionId: string): Buffer {
  return Buffer.from(`${AAD_PREFIX}${connectionId.toLowerCase()}`, 'utf8');
}

export interface SealingKeys {
  current: Buffer | null;
  previous: Buffer | null;
}

export type SealResult = { ok: true; sealed: string; fingerprint: string } | { ok: false; code: 'no_sealing_key' | 'bad_key' | 'bad_connection' | 'too_long' };

/** Seals an Ashby key for one connection under the current sealing key. */
export function sealAshbyKey(ashbyKey: string, connectionId: string, sealingKey: Buffer | null): SealResult {
  if (sealingKey === null || sealingKey.length !== 32) return { ok: false, code: 'no_sealing_key' };
  if (!UUID_RE.test(connectionId.toLowerCase())) return { ok: false, code: 'bad_connection' };
  if (!isUsableAshbyKey(ashbyKey)) return { ok: false, code: 'bad_key' };
  const iv = randomBytes(IV_BYTES);
  const cipher = createCipheriv('aes-256-gcm', sealingKey, iv, { authTagLength: TAG_BYTES });
  cipher.setAAD(aad(connectionId));
  const body = Buffer.concat([cipher.update(ashbyKey, 'utf8'), cipher.final()]);
  const tag = cipher.getAuthTag();
  const sealed = [VERSION, sealingKeyId(sealingKey), iv.toString('base64url'), tag.toString('base64url'), body.toString('base64url')].join('.');
  if (sealed.length > SEALED_MAX_LENGTH) return { ok: false, code: 'too_long' };
  return { ok: true, sealed, fingerprint: ashbyKeyFingerprint(ashbyKey) };
}

export type OpenResult =
  | { ok: true; key: string; sealedWith: 'current' | 'previous' }
  | { ok: false; code: 'malformed' | 'unknown_sealing_key' | 'auth_failed' };

/** Opens a sealed key for one connection with whichever of the two sealing keys sealed it. */
export function openAshbyKey(sealed: string, connectionId: string, keys: SealingKeys): OpenResult {
  const m = SEALED_PATTERN.exec(sealed);
  if (m === null || sealed.length > SEALED_MAX_LENGTH || !UUID_RE.test(connectionId.toLowerCase())) {
    return { ok: false, code: 'malformed' };
  }
  const [, keyId, ivText, tagText, bodyText] = m;
  const candidates: Array<['current' | 'previous', Buffer]> = [];
  if (keys.current !== null && sealingKeyId(keys.current) === keyId) candidates.push(['current', keys.current]);
  if (keys.previous !== null && sealingKeyId(keys.previous) === keyId) candidates.push(['previous', keys.previous]);
  if (candidates.length === 0) return { ok: false, code: 'unknown_sealing_key' };
  const iv = Buffer.from(ivText!, 'base64url');
  const tag = Buffer.from(tagText!, 'base64url');
  if (iv.length !== IV_BYTES || tag.length !== TAG_BYTES) return { ok: false, code: 'malformed' };
  for (const [which, key] of candidates) {
    try {
      const decipher = createDecipheriv('aes-256-gcm', key, iv, { authTagLength: TAG_BYTES });
      decipher.setAAD(aad(connectionId));
      decipher.setAuthTag(tag);
      const plain = Buffer.concat([decipher.update(Buffer.from(bodyText!, 'base64url')), decipher.final()]).toString('utf8');
      if (!isUsableAshbyKey(plain)) return { ok: false, code: 'malformed' };
      return { ok: true, key: plain, sealedWith: which };
    } catch {
      // A wrong AAD (another connection), a changed byte or the wrong key: try the other, then fail.
    }
  }
  return { ok: false, code: 'auth_failed' };
}

export type ResealResult =
  | { ok: true; changed: false }
  | { ok: true; changed: true; sealed: string }
  | { ok: false; code: OpenResultFailure | 'no_sealing_key' | 'reseal_failed' };
type OpenResultFailure = Extract<OpenResult, { ok: false }>['code'];

/** Re-seals a value under the current key when the previous key sealed it; unchanged otherwise. */
export function resealAshbyKey(sealed: string, connectionId: string, keys: SealingKeys): ResealResult {
  if (keys.current === null) return { ok: false, code: 'no_sealing_key' };
  const opened = openAshbyKey(sealed, connectionId, keys);
  if (!opened.ok) return { ok: false, code: opened.code };
  if (opened.sealedWith === 'current') return { ok: true, changed: false };
  const again = sealAshbyKey(opened.key, connectionId, keys.current);
  return again.ok ? { ok: true, changed: true, sealed: again.sealed } : { ok: false, code: 'reseal_failed' };
}
