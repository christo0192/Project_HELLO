/**
 * whatsapp/config.ts: switches and settings for the WhatsApp message before Christy's calls (M050).
 *
 * DARK BY DEFAULT. Nothing here sends a message on its own:
 *   - WHATSAPP_ENABLED=true lets the sender plan and send FIRST messages (the warm notice and the cold
 *     question), and only while the dialler reads the dialable due read (PHONE_DUE_READ_MODE=dialable)
 *     and may really dial (live mode, an allowlist or the pipeline scope, F12). Under the allowlist
 *     scope only the allowlisted numbers get one; a phone-parsing row held by the due read gets none.
 *     Which lanes go out is decided in the database by the switches set with scripts/whatsapp-admin.ts
 *     (warm, cold, tests, pause), all off until an operator turns one on.
 *   - Replies (answers to the candidate's own messages) go out whenever the access token and the phone
 *     number id are set, so a STOP is always answered.
 *   - The webhook handshake (GET) needs only the verify token. The webhook (POST) reads bodies only
 *     with the app secret AND our phone number id (F14); without them it answers 200 `disabled` and
 *     reads nothing, and it never acts on another number's messages.
 *   - WHATSAPP_CHAT_ENABLED=true lets the model answer free-text questions (chat.ts). Off: the fixed
 *     reply.
 *   - Lexy (M052): with WHATSAPP_ENABLED and a sender, Lexy's invites are planned too, but only for the
 *     people the database lets through: its own switches (lexy_manual, lexy_auto, test numbers) are all
 *     off at release. Lexy does not depend on the dialler's mode. WHATSAPP_DAILY_CAP is the total for
 *     both bots per IST day; WHATSAPP_LEXY_DAILY_CAP bounds Lexy and WHATSAPP_CHRISTY_RESERVE is the part
 *     Lexy may not use while a Christy lane is on. The reminder is planned only while
 *     WHATSAPP_TEMPLATE_LEXY_REMINDER names a template (no default: Meta must approve it first).
 *   - M053 "Call me now": WHATSAPP_TAP_ENABLED=true arms the API side (the tap template choice, the
 *     missed / lapsed follow-ups, the chat offer, the urgent read). The database switch
 *     (whatsapp_control.tap_on) must be on as well. The warm notice uses the tap template only while
 *     WHATSAPP_TEMPLATE_WARM_TAP names the approved Meta template (no default).
 *   - M057 "Bot knowledge": WHATSAPP_KNOWLEDGE_ENABLED is ON BY DEFAULT, unlike every other switch here
 *     (owner 2026-12-23: ships on). "false", "0", "off" or "no" (trimmed, any case) switch it off: then the chat workers
 *     make no knowledge read and /api/bot-knowledge answers armed false / 503 not_armed. On, the bots read
 *     live items only when the admin switch (settings.enabled) is on too; with no live item every bot input
 *     is byte for byte as before (parity is the safety, not a switch).
 *   - M067 "Sources" in Bot knowledge: WHATSAPP_SOURCES_ENABLED=true arms the Sources tab (add a web page or
 *     a file, read it, review it, Make live) for admins. Default off: /api/bot-knowledge/sources answers 503
 *     not_armed, the overview has no `sources`, and nothing is read or fetched. The bots use a live source only
 *     while the database switch (whatsapp_source_settings.enabled) is on as well. Bot knowledge off
 *     (WHATSAPP_KNOWLEDGE_ENABLED) closes Sources too: it is a tab of that page. With both, the runtime also has
 *     the daily check of live links (source-watch.ts), which reads only while the database switch is on.
 *   - M063 "book a call time": WHATSAPP_BOOK_ENABLED=true arms the API side (the typed-time reader, the
 *     chat's schedule action, the booked-call urgent read, the staff switch). The database switch
 *     (whatsapp_control.book_on) must be on as well. Off: every request body and reply is today's.
 *   - M066 "Natural chat": WHATSAPP_NATURAL_ENABLED=true arms the API side; the database switch
 *     (whatsapp_control.natural_on) must be on as well. Off: every request body, call and reply is as before.
 *
 * Read lazily from an injectable env map, never at import, and never throws.
 *
 * SECURITY: the access token, the app secret and the verify token are never logged or returned;
 * `describeWhatsappConfig` gives booleans and numbers only.
 */

import { ashbyPhoneParsingEnabled } from '../ashby/config.js';
import { isLiveDialPermitted, loadPhoneScreeningConfig } from '../../lib/phone-screening/config.js';
import type { PlanScope } from './store.js';

// Visible to the env-contract checker, which scans for `process.env.<VAR>`.
const _contractVisibleEnvReads = [
  process.env.WHATSAPP_ENABLED,
  process.env.WHATSAPP_CHAT_ENABLED,
  process.env.WHATSAPP_ACCESS_TOKEN,
  process.env.WHATSAPP_APP_SECRET,
  process.env.WHATSAPP_VERIFY_TOKEN,
  process.env.WHATSAPP_PHONE_NUMBER_ID,
  process.env.WHATSAPP_GRAPH_VERSION,
  process.env.WHATSAPP_BASE_URL,
  process.env.WHATSAPP_TEMPLATE_WARM,
  process.env.WHATSAPP_TEMPLATE_COLD,
  process.env.WHATSAPP_TEMPLATE_LANG,
  process.env.WHATSAPP_DAILY_CAP,
  process.env.WHATSAPP_WARM_IN_FLIGHT,
  process.env.WHATSAPP_HANDOFF_CONTACT,
  process.env.WHATSAPP_CHAT_DAILY_TURNS,
  process.env.WHATSAPP_TEMPLATE_LEXY_INVITE,
  process.env.WHATSAPP_TEMPLATE_LEXY_REMINDER,
  process.env.WHATSAPP_LEXY_DAILY_CAP,
  process.env.WHATSAPP_CHRISTY_RESERVE,
  process.env.WHATSAPP_TAP_ENABLED,
  process.env.WHATSAPP_TEMPLATE_WARM_TAP,
  process.env.WHATSAPP_KNOWLEDGE_ENABLED,
  process.env.WHATSAPP_BOOK_ENABLED,
  process.env.WHATSAPP_SOURCES_ENABLED,
  process.env.WHATSAPP_NATURAL_ENABLED,
];
void _contractVisibleEnvReads;

const PLACEHOLDER = 'replace_me';
const DEFAULT_BASE_URL = 'https://graph.facebook.com';
const DEFAULT_GRAPH_VERSION = 'v21.0';

export interface WhatsappConfig {
  /** WHATSAPP_ENABLED === 'true': first messages may be planned and sent. */
  enabled: boolean;
  /** WHATSAPP_CHAT_ENABLED === 'true': free text goes to the model (chat.ts). */
  chatEnabled: boolean;
  /** Bearer token for the Graph API. Null when unset or the placeholder. Never log it. */
  accessToken: string | null;
  /** Signs the webhook (X-Hub-Signature-256). Null when unset. Never log it. */
  appSecret: string | null;
  /** The webhook GET handshake token. Null when unset. Never log it. */
  verifyToken: string | null;
  /** Meta's id of our WhatsApp number. Null when unset. */
  phoneNumberId: string | null;
  graphVersion: string;
  /** https, or http on localhost only (the fake Meta server in tests). */
  baseUrl: string;
  templateWarm: string | null;
  templateCold: string | null;
  templateLang: string | null;
  /** Lexy's invite template name; null = the texts.ts default (lexy_r1_invite_v1). */
  templateLexyInvite: string | null;
  /** Lexy's reminder template name. NO default: null = no reminder is ever planned (ruling R5). */
  templateLexyReminder: string | null;
  /** First messages per IST day, both bots together (cold questions get at most half of Christy's part). */
  dailyCap: number;
  /** Lexy's first messages (invites and reminders) per IST day, within dailyCap. */
  lexyDailyCap: number;
  /** The part of dailyCap Lexy may not use while a Christy lane is on. */
  christyReserve: number;
  /** Warm notices in flight at once before pacing holds new ones. */
  warmInFlight: number;
  /** Appended to the fallback and handoff replies when set (ruling W16). */
  handoffContact: string | null;
  /** Model turns per IST day across all threads. */
  chatDailyTurns: number;
  /** M053: WHATSAPP_TAP_ENABLED === 'true' arms "Call me now" on the API side. Default false. */
  tapEnabled: boolean;
  /** M053: the approved Meta name of the tap warm notice. NO default: null = the tap template is never sent. */
  templateWarmTap: string | null;
  /** M057: DEFAULT ON; WHATSAPP_KNOWLEDGE_ENABLED "false", "0", "off" or "no" (trimmed, any case) turns it off. */
  knowledgeEnabled: boolean;
  /**
   * M063: WHATSAPP_BOOK_ENABLED === 'true' arms "book a call time" on the API side (the typed-time reader,
   * the chat's schedule action, the booked-call urgent read, the staff switch). Default false.
   */
  bookEnabled: boolean;
  /** M067: WHATSAPP_SOURCES_ENABLED === 'true' arms the Sources tab of Bot knowledge. Default false. */
  sourcesEnabled: boolean;
  /**
   * M066: WHATSAPP_NATURAL_ENABLED === 'true' arms "Natural chat" on the API side (the typed-answer reader, one
   * answer per burst, blue ticks and typing, the new fixed words, the staff switch). Default false.
   */
  naturalEnabled: boolean;
}

function secret(v: string | undefined): string | null {
  if (typeof v !== 'string') return null;
  const t = v.trim();
  return t.length >= 8 && t !== PLACEHOLDER ? t : null;
}

function plain(v: string | undefined, pattern: RegExp): string | null {
  if (typeof v !== 'string') return null;
  const t = v.trim();
  return t.length > 0 && pattern.test(t) ? t : null;
}

function int(v: string | undefined, fallback: number, min: number, max: number): number {
  if (typeof v !== 'string' || !/^\d{1,7}$/.test(v.trim())) return fallback;
  const n = Number(v.trim());
  return Math.min(max, Math.max(min, n));
}

function baseUrl(v: string | undefined): string {
  if (typeof v !== 'string' || v.trim() === '') return DEFAULT_BASE_URL;
  try {
    const u = new URL(v.trim());
    const local = u.hostname === '127.0.0.1' || u.hostname === 'localhost' || u.hostname === '::1';
    if (u.protocol === 'https:' || (u.protocol === 'http:' && local)) return u.origin;
  } catch {
    // fall through
  }
  return DEFAULT_BASE_URL;
}

/** Never throws. */
export function loadWhatsappConfig(source: NodeJS.ProcessEnv = process.env): WhatsappConfig {
  return {
    enabled: source.WHATSAPP_ENABLED === 'true',
    chatEnabled: source.WHATSAPP_CHAT_ENABLED === 'true',
    accessToken: secret(source.WHATSAPP_ACCESS_TOKEN),
    appSecret: secret(source.WHATSAPP_APP_SECRET),
    verifyToken: secret(source.WHATSAPP_VERIFY_TOKEN),
    phoneNumberId: plain(source.WHATSAPP_PHONE_NUMBER_ID, /^\d{5,32}$/),
    graphVersion: plain(source.WHATSAPP_GRAPH_VERSION, /^v\d{1,3}\.\d{1,3}$/) ?? DEFAULT_GRAPH_VERSION,
    baseUrl: baseUrl(source.WHATSAPP_BASE_URL),
    templateWarm: plain(source.WHATSAPP_TEMPLATE_WARM, /^[a-z0-9_]{1,512}$/),
    templateCold: plain(source.WHATSAPP_TEMPLATE_COLD, /^[a-z0-9_]{1,512}$/),
    templateLang: plain(source.WHATSAPP_TEMPLATE_LANG, /^[a-z]{2,3}(_[A-Z]{2})?$/),
    templateLexyInvite: plain(source.WHATSAPP_TEMPLATE_LEXY_INVITE, /^[a-z0-9_]{1,512}$/),
    templateLexyReminder: plain(source.WHATSAPP_TEMPLATE_LEXY_REMINDER, /^[a-z0-9_]{1,512}$/),
    dailyCap: int(source.WHATSAPP_DAILY_CAP, 200, 0, 10000),
    lexyDailyCap: int(source.WHATSAPP_LEXY_DAILY_CAP, 100, 0, 10000),
    christyReserve: int(source.WHATSAPP_CHRISTY_RESERVE, 100, 0, 10000),
    warmInFlight: int(source.WHATSAPP_WARM_IN_FLIGHT, 15, 1, 200),
    handoffContact: plain(source.WHATSAPP_HANDOFF_CONTACT, /^[^\r\n]{1,120}$/),
    chatDailyTurns: int(source.WHATSAPP_CHAT_DAILY_TURNS, 300, 0, 100000),
    tapEnabled: source.WHATSAPP_TAP_ENABLED === 'true',
    templateWarmTap: plain(source.WHATSAPP_TEMPLATE_WARM_TAP, /^[a-z0-9_]{1,512}$/),
    // Fix round (review minor 4): someone switching it off in an incident may type FALSE, 0 or off.
    knowledgeEnabled: !/^(?:false|0|off|no)$/i.test((source.WHATSAPP_KNOWLEDGE_ENABLED ?? '').trim()),
    bookEnabled: source.WHATSAPP_BOOK_ENABLED === 'true',
    sourcesEnabled: source.WHATSAPP_SOURCES_ENABLED === 'true',
    naturalEnabled: source.WHATSAPP_NATURAL_ENABLED === 'true',
  };
}

/** Replies can be sent: a token and our number's id. */
export function whatsappCanSend(c: WhatsappConfig): boolean {
  return c.accessToken !== null && c.phoneNumberId !== null;
}

/** First messages can be planned: the switch, a sender, the dialable due read, and a dialler that
 *  may really dial (F12, the same test as the phone runtime's). */
export function whatsappFirstMessagesActive(c: WhatsappConfig, source: NodeJS.ProcessEnv = process.env): boolean {
  return (
    c.enabled &&
    whatsappCanSend(c) &&
    (source.PHONE_DUE_READ_MODE ?? '').trim() === 'dialable' &&
    isLiveDialPermitted(loadPhoneScreeningConfig(source))
  );
}

/** Lexy's first messages may be planned (M052): the switch and a sender. The database decides who
 *  (Lexy's own switches and test numbers); the dialler's mode does not matter. */
export function whatsappLexyFirstMessagesActive(c: WhatsappConfig): boolean {
  return c.enabled && whatsappCanSend(c);
}

/** M067: Sources is open on this server: its own switch, on a page (Bot knowledge) that is itself open. */
export const sourcesArmed = (c: Pick<WhatsappConfig, 'sourcesEnabled' | 'knowledgeEnabled'>): boolean =>
  c.sourcesEnabled === true && c.knowledgeEnabled === true;

/** Which rows the dialler would dial, read per tick (F8, F12): the due read's phone-parsing hold and,
 *  under the allowlist scope, the allowlisted digests. */
export function whatsappPlanScope(source: NodeJS.ProcessEnv = process.env): PlanScope {
  const phone = loadPhoneScreeningConfig(source);
  return {
    excludePhoneParsing: !ashbyPhoneParsingEnabled(source),
    dialAllowlist: phone.dialScope === 'pipeline' ? null : phone.dialAllowlist,
  };
}

/** Meta's subscribe handshake (GET) may be answered: the verify token alone (W3, F14). */
export function whatsappHandshakeActive(c: WhatsappConfig): boolean {
  return c.verifyToken !== null;
}

/** The webhook may read bodies (POST): the app secret AND our phone number id (F14). */
export function whatsappWebhookActive(c: WhatsappConfig): boolean {
  return c.appSecret !== null && c.phoneNumberId !== null;
}

/** The app secret is set but our number id is not: the webhook stays dark (logged once at start-up). */
export function whatsappWebhookMissingNumberId(c: WhatsappConfig): boolean {
  return c.appSecret !== null && c.phoneNumberId === null;
}

/** Anything to run at all. False with the shipped defaults: no runtime is built. */
export function whatsappRuntimeWanted(c: WhatsappConfig): boolean {
  return c.enabled || whatsappCanSend(c) || whatsappWebhookActive(c);
}

/** Booleans and numbers only. */
export function describeWhatsappConfig(c: WhatsappConfig): Record<string, boolean | number | string> {
  return {
    enabled: c.enabled,
    chatEnabled: c.chatEnabled,
    canSend: whatsappCanSend(c),
    webhook: whatsappWebhookActive(c),
    handshake: whatsappHandshakeActive(c),
    dailyCap: c.dailyCap,
    lexyDailyCap: c.lexyDailyCap,
    christyReserve: c.christyReserve,
    lexyReminder: c.templateLexyReminder !== null,
    tapEnabled: c.tapEnabled,
    warmTap: c.templateWarmTap !== null,
    knowledgeEnabled: c.knowledgeEnabled,
    bookEnabled: c.bookEnabled,
    sourcesEnabled: c.sourcesEnabled,
    naturalEnabled: c.naturalEnabled,
    warmInFlight: c.warmInFlight,
    graphVersion: c.graphVersion,
  };
}
