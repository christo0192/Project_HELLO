/**
 * ashby-partner/config.ts — switches for the Ashby partner (marketplace Assessments) API.
 *
 * DARK BY DEFAULT. The partner routes exist only when `ASHBY_PARTNER_ENABLED`
 * is the literal `true`; unset or anything else answers 404 with no database
 * call (routes.ts). `ASHBY_PARTNER_PRODUCTS` (comma list, default empty) names
 * the products the API may list and start; only `r1` is implemented, any other
 * word is ignored. The connection's own `products` must name it too.
 *
 * Read lazily per request from an injectable env map, never at import, and this
 * module never throws: nothing here can slow or stop API start-up.
 *
 * SECURITY: `ipSalt` keys the HMAC stored as `partner_request_log.ip_hash`. It
 * is never logged or returned; `describeAshbyPartnerConfig` exposes booleans
 * and product words only. Unset (or the `.env.example` placeholder), a random
 * per-process salt is used, so hashes do not correlate across restarts.
 */

import { randomBytes } from 'node:crypto';

// Visible to the env-contract checker, which scans for `process.env.<VAR>`.
const _contractVisibleEnvReads = [
  process.env.ASHBY_PARTNER_ENABLED,
  process.env.ASHBY_PARTNER_PRODUCTS,
  process.env.ASHBY_PARTNER_IP_SALT,
];
void _contractVisibleEnvReads;

/** Products this build implements. A word outside this set is never enabled. */
export const IMPLEMENTED_PARTNER_PRODUCTS = ['r1'] as const;
export type PartnerProduct = (typeof IMPLEMENTED_PARTNER_PRODUCTS)[number];

const SALT_PLACEHOLDER = 'replace_me';
const MIN_SALT_LENGTH = 16;

let processSalt: string | undefined;
function fallbackSalt(): string {
  processSalt ??= randomBytes(32).toString('hex');
  return processSalt;
}

export interface AshbyPartnerConfig {
  /** `ASHBY_PARTNER_ENABLED === 'true'`. Off: every route is 404, no DB call. */
  enabled: boolean;
  /** Implemented products switched on by `ASHBY_PARTNER_PRODUCTS`. */
  products: ReadonlySet<PartnerProduct>;
  /** HMAC key for the stored IP hash; never log or return it. */
  ipSalt: string;
  /** True when `ASHBY_PARTNER_IP_SALT` supplied the salt (false: per-process random). */
  ipSaltConfigured: boolean;
}

function isImplemented(word: string): word is PartnerProduct {
  return (IMPLEMENTED_PARTNER_PRODUCTS as readonly string[]).includes(word);
}

/** Never throws; reads only the three names above. */
export function loadAshbyPartnerConfig(source: NodeJS.ProcessEnv = process.env): AshbyPartnerConfig {
  const enabled = source.ASHBY_PARTNER_ENABLED === 'true';
  const raw = typeof source.ASHBY_PARTNER_PRODUCTS === 'string' ? source.ASHBY_PARTNER_PRODUCTS : '';
  const products = new Set<PartnerProduct>();
  for (const part of raw.split(',')) {
    const word = part.trim().toLowerCase();
    if (isImplemented(word)) products.add(word);
  }
  const salt = typeof source.ASHBY_PARTNER_IP_SALT === 'string' ? source.ASHBY_PARTNER_IP_SALT : '';
  const ipSaltConfigured = salt.length >= MIN_SALT_LENGTH && salt !== SALT_PLACEHOLDER;
  return { enabled, products, ipSalt: ipSaltConfigured ? salt : fallbackSalt(), ipSaltConfigured };
}

/** Booleans and product words only. */
export function describeAshbyPartnerConfig(config: AshbyPartnerConfig): {
  enabled: boolean;
  products: PartnerProduct[];
  ipSaltConfigured: boolean;
} {
  return { enabled: config.enabled, products: [...config.products].sort(), ipSaltConfigured: config.ipSaltConfigured };
}

// ── HIKU invitation mail (M042 part B, S2) ─────────────────────────────────────
//
// `ASHBY_PARTNER_MAIL_ENABLED` (literal `true`) lets the mail queue be claimed; off, mail jobs wait.
// `HIKU_MAIL_PROVIDER` is `resend` or `fake` (`fake` only when NODE_ENV is `test`); anything else is
// no provider. `HIKU_MAIL_RESEND_API_KEY`, `HIKU_MAIL_FROM` and `HIKU_MAIL_DAILY_CAP` (default 100)
// configure it. `HIKU_INVITE_KEY` (+ optional `HIKU_INVITE_KEY_PREVIOUS`), at least 32 random bytes in
// base64, key the invitation token and the suppression HMAC. Read per call, never at import; nothing
// here throws, and `describeHikuMailConfig` exposes booleans only (never a key, a sender or a number
// that could identify the account).

const _contractVisibleMailEnvReads = [
  process.env.ASHBY_PARTNER_MAIL_ENABLED,
  process.env.HIKU_MAIL_PROVIDER,
  process.env.HIKU_MAIL_RESEND_API_KEY,
  process.env.HIKU_MAIL_FROM,
  process.env.HIKU_MAIL_DAILY_CAP,
  process.env.HIKU_INVITE_KEY,
  process.env.HIKU_INVITE_KEY_PREVIOUS,
];
void _contractVisibleMailEnvReads;

export const HIKU_MAIL_DAILY_CAP_DEFAULT = 100;
const HIKU_MAIL_DAILY_CAP_MAX = 10_000;
const HIKU_INVITE_KEY_MIN_BYTES = 32;

/** `HIKU <invites@mail.example.com>` or a bare address; the display name is letters, digits and spaces. */
const HIKU_FROM_PATTERN =
  /^(?:[A-Za-z0-9][A-Za-z0-9 ]{0,39} <[a-z0-9._+-]{1,64}@[a-z0-9-]{1,63}(?:\.[a-z0-9-]{1,63})+>|[a-z0-9._+-]{1,64}@[a-z0-9-]{1,63}(?:\.[a-z0-9-]{1,63})+)$/;
const RESEND_KEY_PATTERN = /^[A-Za-z0-9_-]{10,256}$/;

export type HikuMailProvider = 'resend' | 'fake';

export interface HikuMailConfig {
  /** `ASHBY_PARTNER_MAIL_ENABLED === 'true'`. */
  mailEnabled: boolean;
  /** The configured provider, or null (unset, unknown, or `fake` outside tests). */
  provider: HikuMailProvider | null;
  /** The Resend API key; never log or return it. */
  resendApiKey: string | null;
  /** The validated sender, or null. */
  from: string | null;
  /** Mails per IST day across every connection. */
  dailyCap: number;
  /** The invitation key (>= 32 bytes) or null; never log or return it. */
  inviteKey: Buffer | null;
  /** The previous invitation key, kept during a rotation, or null. */
  inviteKeyPrevious: Buffer | null;
}

function secretValue(raw: unknown): string | null {
  if (typeof raw !== 'string') return null;
  const value = raw.trim();
  return value.length === 0 || value === SALT_PLACEHOLDER ? null : value;
}

function inviteKeyFrom(raw: unknown): Buffer | null {
  const value = secretValue(raw);
  if (value === null || !/^[A-Za-z0-9+/_-]+={0,2}$/.test(value)) return null;
  const bytes = Buffer.from(value.replace(/-/g, '+').replace(/_/g, '/'), 'base64');
  return bytes.length >= HIKU_INVITE_KEY_MIN_BYTES ? bytes : null;
}

/** Never throws; reads only the mail variables (and NODE_ENV for the test adapter). */
export function loadHikuMailConfig(source: NodeJS.ProcessEnv = process.env): HikuMailConfig {
  const providerRaw = typeof source.HIKU_MAIL_PROVIDER === 'string' ? source.HIKU_MAIL_PROVIDER.trim().toLowerCase() : '';
  const provider: HikuMailProvider | null = providerRaw === 'resend'
    ? 'resend'
    : providerRaw === 'fake' && source.NODE_ENV === 'test' ? 'fake' : null;
  const key = secretValue(source.HIKU_MAIL_RESEND_API_KEY);
  const fromRaw = typeof source.HIKU_MAIL_FROM === 'string' ? source.HIKU_MAIL_FROM.trim() : '';
  const capRaw = typeof source.HIKU_MAIL_DAILY_CAP === 'string' ? source.HIKU_MAIL_DAILY_CAP.trim() : '';
  const cap = /^[0-9]{1,6}$/.test(capRaw) ? Number(capRaw) : HIKU_MAIL_DAILY_CAP_DEFAULT;
  return {
    mailEnabled: source.ASHBY_PARTNER_MAIL_ENABLED === 'true',
    provider,
    resendApiKey: key !== null && RESEND_KEY_PATTERN.test(key) ? key : null,
    from: HIKU_FROM_PATTERN.test(fromRaw) ? fromRaw : null,
    dailyCap: cap >= 1 && cap <= HIKU_MAIL_DAILY_CAP_MAX ? cap : HIKU_MAIL_DAILY_CAP_DEFAULT,
    inviteKey: inviteKeyFrom(source.HIKU_INVITE_KEY),
    inviteKeyPrevious: inviteKeyFrom(source.HIKU_INVITE_KEY_PREVIOUS),
  };
}

/** True when the configured provider has everything it needs to send. */
export function hikuMailProviderReady(config: HikuMailConfig): boolean {
  if (config.from === null) return false;
  if (config.provider === 'resend') return config.resendApiKey !== null;
  return config.provider === 'fake';
}

/** Booleans only. */
export function describeHikuMailConfig(config: HikuMailConfig): {
  mailEnabled: boolean;
  providerConfigured: boolean;
  fromConfigured: boolean;
  inviteKeyConfigured: boolean;
  previousInviteKeyConfigured: boolean;
} {
  return {
    mailEnabled: config.mailEnabled,
    providerConfigured: hikuMailProviderReady(config),
    fromConfigured: config.from !== null,
    inviteKeyConfigured: config.inviteKey !== null,
    previousInviteKeyConfigured: config.inviteKeyPrevious !== null,
  };
}
