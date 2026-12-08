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
