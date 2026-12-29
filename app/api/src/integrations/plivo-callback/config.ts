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

/**
 * How long Plivo waits for each address, written after a `#` at its end. Plivo keeps that part to itself. The
 * answer address and the hang-up address are set in the Plivo application (docs/runbooks/phone-inbound-bridge.md),
 * the Dial action and the address after the ringing by our XML. The answer, and what follows the ringing, must stay
 * longer than our own deadline (at most 5.6 s of work).
 */
export const PLIVO_WAITS = {
  answer: '#ct=2000&rt=8000&rc=0',
  'inbound-go': '#ct=2000&rt=8000&rc=1&rp=all',
  hangup: '#ct=2000&rt=5000&rc=1&rp=all',
  'inbound-dial-result': '#ct=2000&rt=5000&rc=1&rp=all',
} as const;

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

// ── A candidate who calls in and is put through to the bot ────────────────────────────────────
/**
 * The settings of the inbound bridge. None of them can stop the API or throw: this process also runs the
 * outbound dialler. Anything missing, unreadable or out of bounds means "inbound is off": the caller hears
 * today's recorded message, and `describePhoneInboundConfig` says why.
 *
 * Switches count as on only for exactly `on` or `true` (the early ringing only for `answered` or `on`). The audience is the
 * pilot unless it is exactly `all`. The settings of the inbound server itself live in `livekit-phone-inbound/server`.
 */
const _inboundEnvReads = [
  process.env.PHONE_INBOUND_BOT_ENABLED,
  process.env.PHONE_INBOUND_AUDIENCE,
  process.env.PHONE_INBOUND_ALLOW_DIGESTS,
  process.env.PHONE_INBOUND_UNKNOWN_CLIPS,
  process.env.PHONE_INBOUND_INFO_CALLS,
  process.env.PHONE_INBOUND_HONOUR_HALT,
  process.env.PHONE_INBOUND_WAIT_LIMIT_MS,
  process.env.PHONE_INBOUND_BRIDGE_ALLOWANCE_MS,
  process.env.PHONE_INBOUND_ANSWER_DEADLINE_MS,
  process.env.PHONE_INBOUND_BARRIER_MS,
  process.env.PHONE_INBOUND_AGENT_NAME,
  process.env.PHONE_INBOUND_EARLY_RING,
  process.env.PHONE_INBOUND_CALLER_ID_OVERRIDE,
  process.env.PHONE_INBOUND_SIP_USER,
  process.env.PHONE_INBOUND_SIP_PASSWORD,
  process.env.LIVEKIT_SIP_SUBDOMAIN,
];
void _inboundEnvReads;

export interface PhoneInboundConfig {
  /** The switch alone. */
  readonly enabled: boolean;
  /** The switch, and every setting the bridge needs. Only this lets a call off today's path. */
  readonly on: boolean;
  readonly audience: 'pilot' | 'all';
  /** Pilot callers from the setting, beside the list the server keeps. Never logged. */
  readonly allowDigests: readonly string[];
  readonly badDigests: number;
  readonly unknownClips: boolean;
  readonly infoCalls: boolean;
  readonly honourHalt: boolean;
  /** A caller for the bot hears ringing at once, and is sent on when the bot is there. */
  readonly earlyRing: boolean;
  /** The ringing is played in a call that is already picked up, not before it is. */
  readonly ringAnswered: boolean;
  /** The most time /answer may take. 0 when the timing settings are not usable. */
  readonly deadlineMs: number;
  /** The most time spent waiting for the bot in the room; the deadline still cuts it. */
  readonly barrierMs: number;
  readonly timingOk: boolean;
  readonly agentName: string;
  readonly showOurLine: boolean;
  readonly sipUser: string;
  readonly sipPassword: string;
  readonly sipSubdomain: string;
  readonly liveKitReady: boolean;
  /** Plivo's signature can be checked. The bridge XML holds the trunk's password, so the URL key is not enough. */
  readonly signatureReady: boolean;
}

const DEADLINE_MIN_MS = 3_000;
const DEADLINE_START_MS = 5_500;
/** A second less than Plivo waits for the answer (`rt`), whatever the settings say. */
const DEADLINE_MAX_MS = Number(/rt=([0-9]+)/.exec(PLIVO_WAITS.answer)![1]) - 1_000;

const isOn = (raw: string | undefined): boolean => raw === 'on' || raw === 'true';

/** A whole number inside the bounds; the default when unset; null for anything else. */
function wholeMs(raw: string | undefined, unset: number, min: number, max: number): number | null {
  if (raw === undefined || raw.trim() === '') return unset;
  if (!/^[0-9]{1,6}$/.test(raw.trim())) return null;
  const n = Number(raw.trim());
  return n >= min && n <= max ? n : null;
}

const matching = (raw: string | undefined, shape: RegExp): string => {
  const value = (raw ?? '').trim();
  return shape.test(value) ? value : '';
};

export function loadPhoneInboundConfig(source: NodeJS.ProcessEnv = process.env): PhoneInboundConfig {
  const waitLimit = wholeMs(source.PHONE_INBOUND_WAIT_LIMIT_MS, 8_000, 4_000, 15_000);
  const allowance = wholeMs(source.PHONE_INBOUND_BRIDGE_ALLOWANCE_MS, 2_500, 500, 10_000);
  const barrier = wholeMs(source.PHONE_INBOUND_BARRIER_MS, 3_000, 1_000, 6_000);
  // The caller waits for our reply and then for the bridge, so the reply gets what the bridge leaves.
  const latest = waitLimit !== null && allowance !== null ? Math.min(waitLimit - allowance, DEADLINE_MAX_MS) : 0;
  const deadline = latest < DEADLINE_MIN_MS ? null : wholeMs(
    source.PHONE_INBOUND_ANSWER_DEADLINE_MS, Math.min(DEADLINE_START_MS, latest), DEADLINE_MIN_MS, latest);
  const timingOk = deadline !== null && barrier !== null;

  const listed = (source.PHONE_INBOUND_ALLOW_DIGESTS ?? '').split(/[\s,]+/).filter((d) => d !== '');
  const allowDigests = listed.map((d) => d.toLowerCase()).filter((d) => /^[0-9a-f]{64}$/.test(d));

  const enabled = isOn(source.PHONE_INBOUND_BOT_ENABLED);
  // Letters and digits only: they travel in the bridge XML, and Plivo refuses other characters there.
  const sipUser = matching(source.PHONE_INBOUND_SIP_USER, /^[A-Za-z0-9]{1,64}$/);
  const sipPassword = matching(source.PHONE_INBOUND_SIP_PASSWORD, /^[A-Za-z0-9]{16,128}$/);
  const sipSubdomain = matching(source.LIVEKIT_SIP_SUBDOMAIN, /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/);
  const agentName = (source.PHONE_INBOUND_AGENT_NAME ?? '').trim() === ''
    ? 'phone-inbound' : matching(source.PHONE_INBOUND_AGENT_NAME, /^[A-Za-z0-9_-]{1,64}$/);
  const liveKitReady = /^(?:wss?|https?):\/\/[^\s/]+/i.test((source.LIVEKIT_URL ?? '').trim())
    && [source.LIVEKIT_API_KEY, source.LIVEKIT_API_SECRET].every((v) => (v ?? '').trim() !== '');
  const signatureReady = provisionedToken(source.PLIVO_AUTH_TOKEN) !== null;

  return {
    enabled,
    on: enabled && timingOk && liveKitReady && signatureReady && sipUser !== '' && sipPassword !== '' && sipSubdomain !== ''
      && agentName !== '',
    audience: source.PHONE_INBOUND_AUDIENCE === 'all' ? 'all' : 'pilot',
    allowDigests,
    badDigests: listed.length - allowDigests.length,
    unknownClips: isOn(source.PHONE_INBOUND_UNKNOWN_CLIPS),
    infoCalls: isOn(source.PHONE_INBOUND_INFO_CALLS),
    honourHalt: isOn(source.PHONE_INBOUND_HONOUR_HALT),
    earlyRing: source.PHONE_INBOUND_EARLY_RING === 'on' || source.PHONE_INBOUND_EARLY_RING === 'answered',
    ringAnswered: source.PHONE_INBOUND_EARLY_RING === 'answered',
    deadlineMs: deadline ?? 0,
    barrierMs: barrier ?? 0,
    timingOk,
    agentName,
    showOurLine: isOn(source.PHONE_INBOUND_CALLER_ID_OVERRIDE),
    sipUser,
    sipPassword,
    sipSubdomain,
    liveKitReady,
    signatureReady,
  };
}

/** For health and the start-up log: booleans, counts and milliseconds, never a value that is secret. */
export function describePhoneInboundConfig(c: PhoneInboundConfig): {
  enabled: boolean; on: boolean; audience: 'pilot' | 'all'; pilot_setting_count: number; bad_digests: number;
  inbound_timing_bad: boolean; sip_ready: boolean; livekit_ready: boolean; signature_ready: boolean; agent_name_ok: boolean;
  unknown_clips: boolean; info_calls: boolean; honour_halt: boolean; early_ring: boolean; deadline_ms: number; barrier_ms: number } {
  return {
    enabled: c.enabled,
    on: c.on,
    audience: c.audience,
    pilot_setting_count: c.allowDigests.length,
    bad_digests: c.badDigests,
    inbound_timing_bad: !c.timingOk,
    sip_ready: c.sipUser !== '' && c.sipPassword !== '' && c.sipSubdomain !== '',
    livekit_ready: c.liveKitReady,
    signature_ready: c.signatureReady,
    agent_name_ok: c.agentName !== '',
    unknown_clips: c.unknownClips,
    info_calls: c.infoCalls,
    honour_halt: c.honourHalt,
    early_ring: c.earlyRing,
    deadline_ms: c.deadlineMs,
    barrier_ms: c.barrierMs,
  };
}
