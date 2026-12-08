/**
 * ashby-partner/invite-token.ts — the HIKU invitation token and the suppression HMAC (M042 part B, S2).
 *
 * TOKEN (design 3.2 / 4.5). `<b64url(16-byte invite uuid)>.<generation>.<b64url(HMAC-SHA256(key,
 * 'hiku:invite:v1|' + inviteId + '|' + generation))>`: 22 + 1 + 43 characters. It names ONE invitation
 * by its random `invite_id` (never Ashby's assessment id) and is never stored: the mail worker derives
 * it again from `invite_id`, `invite_generation` and `HIKU_INVITE_KEY` at send time. A rotation
 * (`resend-invite --rotate`) bumps the generation, so an earlier link stops verifying.
 *
 * SUPPRESSION HMAC (ruling R2). HMAC-SHA256(key, 'hiku:email:v1|' + normalised address), hex. The
 * address is normalised exactly as /book normalises a typed one (`normalizeInviteEmail`). Checked under
 * the current AND the previous key, so a key rotation does not lose recent suppressions.
 *
 * PURE. No I/O, no clock, no environment read: keys are passed in. Nothing here logs or throws on bad
 * input; a malformed value answers null.
 */

import { createHmac, timingSafeEqual } from 'node:crypto';

/** The strict shape of a token; anything else is refused before any MAC work. */
export const PARTNER_INVITE_TOKEN_PATTERN = /^[A-Za-z0-9_-]{22}\.[1-9]\.[A-Za-z0-9_-]{43}$/;

/**
 * The /book normalisation of a typed address, COPIED from `normalizePublicEmail`
 * (the public booking normaliser, with `sanitizeEmail` of the custom integration's candidate profile):
 * NFC, trimmed, at most 254 characters, exactly one `@` with text either side, no whitespace, control
 * or format character, then lower-case and NFC again and checked again. A copy, not an import: the
 * partner module may import neither the Meet lane (`r1-meet-dark.test.ts`) nor the custom Ashby
 * integration (`ashby-partner-app.test.ts`). `ashby-partner-mail-render.test.ts` proves the copy equals
 * `normalizePublicEmail` over a fixed corpus, so a change on either side fails a test.
 */
export function normalizeInviteEmail(raw: string): string | null {
  if (typeof raw !== 'string' || raw.length > 1024) return null;
  const check = (value: string): string | null => {
    const email = value.trim();
    if (email.length > 254 || /[\s\p{Cc}\p{Cf}]/u.test(email)) return null;
    const at = email.indexOf('@');
    if (at <= 0 || at !== email.lastIndexOf('@') || at === email.length - 1) return null;
    return email;
  };
  const sanitized = check(raw.normalize('NFC'));
  if (sanitized === null) return null;
  const checked = check(sanitized.toLowerCase().normalize('NFC'));
  return checked === null || checked.length > 254 ? null : checked;
}

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const TOKEN_DOMAIN = 'hiku:invite:v1';
const EMAIL_DOMAIN = 'hiku:email:v1';
/** A usable key has at least 32 bytes (design 3.1). */
export const MIN_INVITE_KEY_BYTES = 32;

export interface InviteKeys {
  current: Buffer;
  previous?: Buffer | null;
}

function usableKey(key: Buffer | null | undefined): key is Buffer {
  return Buffer.isBuffer(key) && key.length >= MIN_INVITE_KEY_BYTES;
}

function uuidToBytes(inviteId: string): Buffer | null {
  if (typeof inviteId !== 'string') return null;
  const id = inviteId.toLowerCase();
  if (!UUID_RE.test(id)) return null;
  return Buffer.from(id.replace(/-/g, ''), 'hex');
}

function bytesToUuid(bytes: Buffer): string {
  const h = bytes.toString('hex');
  return `${h.slice(0, 8)}-${h.slice(8, 12)}-${h.slice(12, 16)}-${h.slice(16, 20)}-${h.slice(20)}`;
}

function mac(key: Buffer, inviteId: string, generation: number): Buffer {
  return createHmac('sha256', key).update(`${TOKEN_DOMAIN}|${inviteId}|${generation}`).digest();
}

function validGeneration(generation: number): boolean {
  return Number.isInteger(generation) && generation >= 1 && generation <= 9;
}

/** The token for one invitation, or null when an input is malformed. */
export function mintPartnerInviteToken(inviteId: string, generation: number, key: Buffer): string | null {
  const bytes = uuidToBytes(inviteId);
  if (!bytes || !validGeneration(generation) || !usableKey(key)) return null;
  const id = bytesToUuid(bytes);
  return `${bytes.toString('base64url')}.${generation}.${mac(key, id, generation).toString('base64url')}`;
}

/**
 * The invitation a token names, or null. The MAC is compared with `timingSafeEqual` under the current
 * key, then under the previous key when one is given.
 */
export function verifyPartnerInviteToken(
  token: string,
  keys: InviteKeys,
): { inviteId: string; generation: number } | null {
  if (typeof token !== 'string' || !PARTNER_INVITE_TOKEN_PATTERN.test(token)) return null;
  const [idPart, genPart, macPart] = token.split('.') as [string, string, string];
  const bytes = Buffer.from(idPart, 'base64url');
  const given = Buffer.from(macPart, 'base64url');
  // Canonical encodings only: a 22-character part whose spare bits are set decodes to the same 16
  // bytes as another string; re-encoding refuses those aliases.
  if (bytes.length !== 16 || bytes.toString('base64url') !== idPart) return null;
  if (given.length !== 32 || given.toString('base64url') !== macPart) return null;
  const generation = Number(genPart);
  const inviteId = bytesToUuid(bytes);
  for (const key of [keys.current, keys.previous]) {
    if (!usableKey(key)) continue;
    if (timingSafeEqual(mac(key, inviteId, generation), given)) return { inviteId, generation };
  }
  return null;
}

/** HMAC (hex) of the normalised address under one key, or null when the address is not usable. */
export function partnerEmailHmac(email: string, key: Buffer): string | null {
  if (!usableKey(key)) return null;
  const normalized = normalizeInviteEmail(email);
  if (normalized === null) return null;
  return createHmac('sha256', key).update(`${EMAIL_DOMAIN}|${normalized}`).digest('hex');
}

/** The address's HMAC under the current key and, when given, the previous key (distinct, in that order). */
export function partnerEmailHmacs(email: string, keys: InviteKeys): string[] {
  const out: string[] = [];
  for (const key of [keys.current, keys.previous]) {
    if (!usableKey(key)) continue;
    const h = partnerEmailHmac(email, key);
    if (h !== null && !out.includes(h)) out.push(h);
  }
  return out;
}

/** The first WEB_ORIGIN entry without a trailing slash. */
export function firstWebOrigin(raw: string): string {
  return (raw.split(',')[0] ?? '').trim().replace(/\/+$/, '');
}

/**
 * The /book link (design 4.5): the home invitation is plain `/book` (the home match finds the person
 * through Ashby by the typed address); a partner invitation carries the token in the fragment, which
 * browsers never send to a server or put in a Referer.
 */
export function partnerInviteLink(webOrigin: string, token: string | null): string {
  const base = `${firstWebOrigin(webOrigin)}/book`;
  return token === null ? base : `${base}#i=${token}`;
}

/**
 * The only shapes a link may take: an https origin (http only for a loopback host), the path `/book`
 * and, for a partner invitation, `#i=<token>`. The renderer refuses anything else.
 */
export const PARTNER_INVITE_LINK_PATTERN =
  /^(?:https:\/\/[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?)*|http:\/\/(?:localhost|127\.0\.0\.1))(?::[0-9]{1,5})?\/book(?:#i=[A-Za-z0-9_-]{22}\.[1-9]\.[A-Za-z0-9_-]{43})?$/;
