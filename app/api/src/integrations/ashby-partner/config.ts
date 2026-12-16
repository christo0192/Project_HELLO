/**
 * ashby-partner/config.ts — switches for the Ashby partner (marketplace Assessments) API.
 *
 * DARK BY DEFAULT. The partner routes exist only when `ASHBY_PARTNER_ENABLED`
 * is the literal `true`; unset or anything else answers 404 with no database
 * call (routes.ts). `ASHBY_PARTNER_PRODUCTS` (comma list, default empty) names
 * the products the API may list and start: `r1` (the mock call on /book) and
 * `phone` (Christy's AI phone screening, reported only, never a dial); any
 * other word is ignored. The connection's own `products` must name it too, and
 * `phone` is further limited to the HOME connection with the update switch on
 * (routes.ts).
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
export const IMPLEMENTED_PARTNER_PRODUCTS = ['r1', 'phone'] as const;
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

// ── Status and results back to Ashby (M042 part B, S6) ──────────────────────────
//
// `ASHBY_PARTNER_UPDATES_ENABLED` (literal `true`) lets the `ashby-partner-update` queue be claimed and
// runs the reconcile loop; off, update jobs wait and nothing is sent to Ashby. `ASHBY_PARTNER_SECRET_KEY`
// (+ optional `ASHBY_PARTNER_SECRET_KEY_PREVIOUS` during a rotation), exactly 32 random bytes in base64,
// seal a customer's Ashby key at rest (secrets.ts). Read per call, never at import; nothing here throws;
// the describe function returns booleans only.
//
// The HOME connection's key source `home_env` uses the custom integration's own `ASHBY_API_KEY`, and so
// obeys that integration's "stop all Ashby writes" switches: `ASHBY_INTEGRATION_ENABLED` with a usable
// `ASHBY_WEBHOOK_SECRET`, AND `ASHBY_RUNTIME_ENABLED` (the same rule the Meet feedback job applies before
// its Ashby write). The rule is COPIED here, not imported: this module may not import the custom
// integration (fence test). ashby-partner-update-worker.test.ts proves the copy agrees with the original.

const _contractVisibleUpdateEnvReads = [
  process.env.ASHBY_PARTNER_UPDATES_ENABLED,
  process.env.ASHBY_PARTNER_SECRET_KEY,
  process.env.ASHBY_PARTNER_SECRET_KEY_PREVIOUS,
  process.env.ASHBY_INTEGRATION_ENABLED,
  process.env.ASHBY_WEBHOOK_SECRET,
  process.env.ASHBY_RUNTIME_ENABLED,
  process.env.ASHBY_API_KEY,
];
void _contractVisibleUpdateEnvReads;

const SEALING_KEY_BYTES = 32;
/** The custom integration's minimum lengths (its webhook secret and its API key). */
const HOME_MIN_SECRET_LENGTH = 16;

export interface AshbyPartnerUpdatesConfig {
  /** `ASHBY_PARTNER_UPDATES_ENABLED === 'true'`. */
  updatesEnabled: boolean;
  /** The current sealing key (exactly 32 bytes) or null; never log or return it. */
  secretKey: Buffer | null;
  /** The previous sealing key, kept during a rotation, or null. */
  secretKeyPrevious: Buffer | null;
}

function sealingKeyFrom(raw: unknown): Buffer | null {
  const value = secretValue(raw);
  if (value === null || !/^[A-Za-z0-9+/_-]+={0,2}$/.test(value)) return null;
  const bytes = Buffer.from(value.replace(/-/g, '+').replace(/_/g, '/'), 'base64');
  return bytes.length === SEALING_KEY_BYTES ? bytes : null;
}

/** Never throws; reads only the three update variables. */
export function loadAshbyPartnerUpdatesConfig(source: NodeJS.ProcessEnv = process.env): AshbyPartnerUpdatesConfig {
  return {
    updatesEnabled: source.ASHBY_PARTNER_UPDATES_ENABLED === 'true',
    secretKey: sealingKeyFrom(source.ASHBY_PARTNER_SECRET_KEY),
    secretKeyPrevious: sealingKeyFrom(source.ASHBY_PARTNER_SECRET_KEY_PREVIOUS),
  };
}

/** Booleans only. */
export function describeAshbyPartnerUpdatesConfig(config: AshbyPartnerUpdatesConfig): {
  updatesEnabled: boolean;
  secretKeyConfigured: boolean;
  previousSecretKeyConfigured: boolean;
} {
  return {
    updatesEnabled: config.updatesEnabled,
    secretKeyConfigured: config.secretKey !== null,
    previousSecretKeyConfigured: config.secretKeyPrevious !== null,
  };
}

/**
 * The custom integration's "stop all Ashby writes" rule, copied: the master switch with a usable
 * webhook secret, AND the runtime switch. False means no write to the home organisation's Ashby.
 */
export function homeAshbyWritesActive(source: NodeJS.ProcessEnv = process.env): boolean {
  const secret = typeof source.ASHBY_WEBHOOK_SECRET === 'string' ? source.ASHBY_WEBHOOK_SECRET : '';
  const secretUsable = secret.length >= HOME_MIN_SECRET_LENGTH && secret !== SALT_PLACEHOLDER;
  return source.ASHBY_INTEGRATION_ENABLED === 'true' && secretUsable && source.ASHBY_RUNTIME_ENABLED === 'true';
}

/** The home organisation's Ashby key (`ASHBY_API_KEY`) when usable, else null. Never log or return it. */
export function homeAshbyApiKey(source: NodeJS.ProcessEnv = process.env): string | null {
  const key = typeof source.ASHBY_API_KEY === 'string' ? source.ASHBY_API_KEY : '';
  return key.length >= HOME_MIN_SECRET_LENGTH && key !== SALT_PLACEHOLDER ? key : null;
}

// ── Call now (Christy) (M042, 0214) ─────────────────────────────────────────────
//
// `ASHBY_PARTNER_CALL_NOW_ENABLED` (literal `true`, AND `ASHBY_PARTNER_ENABLED`) lists and starts the
// "Call now (Christy)" phone type, runs its 60 s reconcile, and lets the phone due loop read the urgent
// queue between two dials. Off (the default): the type is hidden and refused, no call-now function is
// called, and the due loop makes exactly today's reads and calls. Read per call, never at import.

const _contractVisibleCallNowEnvReads = [
  process.env.ASHBY_PARTNER_CALL_NOW_ENABLED,
];
void _contractVisibleCallNowEnvReads;

/** True only when the partner switch and the Call now switch are both the literal `true`. Never throws. */
export function loadAshbyPartnerCallNowEnabled(source: NodeJS.ProcessEnv = process.env): boolean {
  return source.ASHBY_PARTNER_ENABLED === 'true' && source.ASHBY_PARTNER_CALL_NOW_ENABLED === 'true';
}
