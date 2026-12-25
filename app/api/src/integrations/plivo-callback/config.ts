/**
 * plivo-callback/config.ts — the switch and settings of the call-back line (M064).
 *
 * When someone rings one of our caller numbers back, Plivo posts to
 * `/api/integrations/plivo-callback/<KEY>/answer|digits|hangup`. That route is
 * public (Plivo sends no session), so the secret path key is its gate.
 *
 * DARK BY DEFAULT. `active` is true only when ALL of these hold:
 *   - `PLIVO_CALLBACK_ENABLED` is exactly `on` (it also arms the due lane);
 *   - `PLIVO_CALLBACK_URL_KEY` matches `^[A-Za-z0-9_-]{43,128}$`;
 *   - `PLIVO_CALLBACK_BASE_URL` is an https URL with no query, no fragment and
 *     no trailing slash (the exact prefix Plivo calls, so the V3 signed URL can
 *     be rebuilt from config, never from request headers).
 * Not active ⇒ every route answers 503 having made no database and no network
 * call.
 *
 * `PLIVO_CALLBACK_AUDIO_BASE_URL` (https, no query) points at the recorded
 * clips; empty ⇒ the route speaks the script with Plivo's own voice.
 *
 * `PLIVO_AUTH_TOKEN` (existing) is read with the rule of `plivo-phone/config.ts`:
 * at least `MIN_PLIVO_AUTH_TOKEN_LENGTH` characters after trimming, otherwise
 * "not provisioned" (null). When provisioned, the V3 signature becomes
 * mandatory on the call-back routes; when not, the key alone authenticates.
 *
 * Read lazily from an injectable env map, never at import, and never throws.
 *
 * SECURITY: the key, the token and the URLs are never logged or returned;
 * `describePlivoCallbackConfig` gives booleans only.
 */

import { MIN_PLIVO_AUTH_TOKEN_LENGTH } from '../plivo-phone/config.js';

// Keep the env names visible to `scripts/check-env-contract.mjs`, which scans
// for literal `process.env.<VAR>` reads. Functional reads go through the
// injectable `source` map below.
const _contractVisibleEnvReads = [
  process.env.PLIVO_CALLBACK_ENABLED,
  process.env.PLIVO_CALLBACK_URL_KEY,
  process.env.PLIVO_CALLBACK_BASE_URL,
  process.env.PLIVO_CALLBACK_AUDIO_BASE_URL,
  process.env.PLIVO_AUTH_TOKEN,
];
void _contractVisibleEnvReads;

/** The path key grammar: URL-safe base64 alphabet, 43 to 128 characters. */
const URL_KEY_RE = /^[A-Za-z0-9_-]{43,128}$/;

export interface PlivoCallbackConfig {
  readonly enabled: boolean;          // PLIVO_CALLBACK_ENABLED exactly 'on'
  readonly key: string;               // '' unless valid
  readonly baseUrl: string;           // '' unless valid
  readonly audioBaseUrl: string;      // '' = Speak only
  readonly authToken: string | null;  // PLIVO_AUTH_TOKEN when ≥ 16 characters, else null
  readonly active: boolean;           // enabled && key valid && base URL valid
}

function validKey(raw: string | undefined): string {
  return typeof raw === 'string' && URL_KEY_RE.test(raw) ? raw : '';
}

/**
 * An https URL with no query, returned as written (never re-serialised).
 * `noFragment` / `noTrailingSlash` add the base URL's two extra rules.
 */
function validHttpsUrl(
  raw: string | undefined,
  rules: { readonly noFragment: boolean; readonly noTrailingSlash: boolean },
): string {
  if (typeof raw !== 'string' || raw === '') return '';
  // The raw text is checked as well as the parse: `new URL` drops an empty
  // `?` or `#`, and the signed URL is rebuilt from the raw text.
  if (raw.includes('?')) return '';
  if (rules.noFragment && raw.includes('#')) return '';
  if (rules.noTrailingSlash && raw.endsWith('/')) return '';
  if (/\s/.test(raw)) return '';
  try {
    const u = new URL(raw);
    if (u.protocol !== 'https:') return '';
    if (u.search !== '') return '';
    if (rules.noFragment && u.hash !== '') return '';
    return raw;
  } catch {
    return '';
  }
}

function provisionedToken(raw: string | undefined): string | null {
  const value = typeof raw === 'string' ? raw.trim() : '';
  return value.length >= MIN_PLIVO_AUTH_TOKEN_LENGTH ? value : null;
}

export function loadPlivoCallbackConfig(
  source: NodeJS.ProcessEnv = process.env,
): PlivoCallbackConfig {
  const enabled = source.PLIVO_CALLBACK_ENABLED === 'on';
  const key = validKey(source.PLIVO_CALLBACK_URL_KEY);
  const baseUrl = validHttpsUrl(source.PLIVO_CALLBACK_BASE_URL, {
    noFragment: true,
    noTrailingSlash: true,
  });
  const audioBaseUrl = validHttpsUrl(source.PLIVO_CALLBACK_AUDIO_BASE_URL, {
    noFragment: false,
    noTrailingSlash: false,
  });
  return {
    enabled,
    key,
    baseUrl,
    audioBaseUrl,
    authToken: provisionedToken(source.PLIVO_AUTH_TOKEN),
    active: enabled && key !== '' && baseUrl !== '',
  };
}

/** Health-safe projection: booleans only, never the key, a URL or the token. */
export function describePlivoCallbackConfig(c: PlivoCallbackConfig): {
  enabled: boolean; keyValid: boolean; baseUrlValid: boolean; audioConfigured: boolean;
  tokenProvisioned: boolean; active: boolean } {
  return {
    enabled: c.enabled,
    keyValid: c.key !== '',
    baseUrlValid: c.baseUrl !== '',
    audioConfigured: c.audioBaseUrl !== '',
    tokenProvisioned: c.authToken !== null,
    active: c.active,
  };
}
