/**
 * plivo-callback/router.ts — the call-back line's public webhook (M064).
 *
 *   POST /api/integrations/plivo-callback/:key/answer   (Plivo answer_url)
 *   POST /api/integrations/plivo-callback/:key/digits   (the GetDigits action)
 *   POST /api/integrations/plivo-callback/:key/hangup   (Plivo hangup_url)
 *   POST /api/integrations/plivo-callback/:key/inbound-go   (after the ringing: the Redirect of our own XML)
 *   POST /api/integrations/plivo-callback/:key/inbound-dial-result   (the bridge's Dial action)
 *
 * Someone rings one of our caller numbers back. Plivo asks /answer what to do;
 * we answer with a recorded greeting in Christy's voice and one key press
 * (1 = call me back through the normal dialler, 9 = stop calls, confirmed by a
 * second 9). No AI agent is on this call. Mounted by the integration package
 * ABOVE the authentication middleware: Plivo sends no session.
 *
 * With inbound calls switched on (`PHONE_INBOUND_BOT_ENABLED` and its settings)
 * a known caller is put through to the bot instead: inbound.ts decides, and
 * everybody else, and every fault, still gets the greeting. Switched off,
 * /answer, /digits and /hangup do exactly what they did before: reading the
 * settings is all that is added. /inbound-dial-result and
 * /inbound-go work whatever that switch says, so a call that began before it
 * was turned off still ends well.
 *
 * ── THE GATES, IN ORDER (design §5.2) ─────────────────────────────────
 *   1. Not `active` (switch off, key invalid, base URL invalid) → 503 JSON,
 *      no store, no verify, no body parse, no audio probe.
 *   2. Path key: sha256 of the presented key and of the configured key are
 *      compared with `timingSafeEqual` (two 32-byte digests: no length
 *      oracle). Mismatch → 404 with an EMPTY body. A catch-all answers the
 *      same empty 404 (no log) for any other path or method under the mount,
 *      so a missing key segment looks like a wrong key and never reaches the
 *      session authentication below the mount.
 *   3. When `PLIVO_AUTH_TOKEN` is provisioned, the Plivo V3 signature over
 *      `${baseUrl}/${key}/<route>` (from config, never from request headers)
 *      is mandatory; failure → the hangup XML (or `{"ok":true}` on /hangup),
 *      no store call. Not provisioned → the key alone authenticates, and nothing
 *      of the bridge is reachable: its XML holds the trunk's password.
 *   4. Parameters are validated before use: `CallUUID` must be a lowercase
 *      uuid (after lower-casing); `From`/`To` are accepted only as Indian
 *      numbers (`91` + ten digits, one optional leading `+`) and normalised to
 *      `+91…`, anything else becomes null; `Digits` is passed only as a short
 *      string of keypad characters (else `''`, which the SQL reads as "other");
 *      `BillDuration` only as a non-negative integer (else null). A bad
 *      CallUUID → the goodbye XML. `store.answer` answering null (invalid)
 *      → the goodbye XML too, logged as `plivo_callback_bad_params`.
 *   5. The store call. Any error → 200 with the goodbye XML (or `{"ok":true}`),
 *      never 500: Plivo must not re-post a step.
 *
 * ── WHAT IS NEVER LOGGED, ECHOED OR RETURNED ──────────────────────────
 * The key, the URL, the path, `From`, `To`, `CallUUID`, the digits and the XML.
 * Log lines are fixed codes (`error_category`) plus, for a `/digits` that ends
 * a call, the closed outcome code. The responses never say whether the
 * caller's number belongs to a candidate: one press-1 line and one closing
 * line for every caller.
 */

import express, { Router, type NextFunction, type Request, type Response } from 'express';
import { createHash, timingSafeEqual } from 'node:crypto';
import { createLogger } from '../../lib/logger.js';
import {
  verifyPlivoSignature,
  PLIVO_SIGNATURE_HEADER,
  PLIVO_NONCE_HEADER,
} from '../plivo-phone/verify.js';
import {
  describePhoneInboundConfig,
  loadPhoneInboundConfig,
  loadPlivoCallbackConfig,
  PLIVO_WAITS,
  type PhoneInboundConfig,
  type PlivoCallbackConfig,
} from './config.js';
import { withLimit, type InboundCalls } from './inbound.js';
import { createRecent } from './recent.js';
import { createCallbackAudio, RING_CLIP, type CallbackAudio, type RefreshingCallbackAudio } from './audio.js';
import {
  createPlivoCallbackStore,
  isCallbackOutcome,
  type PlivoCallbackStore,
} from './stores.js';
import {
  buildCallbackGreetingXml,
  buildCallbackSayXml,
  buildInboundBridgeXml,
  buildInboundRingXml,
  buildUnknownCallerXml,
  CALLBACK_STALE_XML,
  type CallbackXmlContext,
} from './xml.js';

/** A Plivo callback body is a handful of short form fields. */
const BODY_LIMIT = '16kb';

/** The canonical uuid form the table's CHECK enforces. */
const CALL_UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

/** An Indian number as Plivo delivers it: digits, `91` first, no `+` (one is tolerated). */
const IN_NUMBER_DIGITS_RE = /^91[0-9]{10}$/;

/** What may be handed on as the pressed digits: a short run of keypad characters. */
const DIGITS_RE = /^[0-9*#]{1,32}$/;

/** Plivo's BillDuration: whole seconds. */
const BILL_RE = /^[0-9]{1,9}$/;

type RouteName = 'answer' | 'digits' | 'hangup' | 'inbound-go' | 'inbound-dial-result';

/** Plivo's words for how a Dial ended; anything else is logged as `other`. */
const DIAL_STATUSES: readonly string[] = ['completed', 'busy', 'failed', 'cancel', 'timeout', 'no-answer'];

/** How long the inbound side waits for a hang-up to be stored. */
const HANGUP_STORED_MS = 2_000;

/** Longer than any call. */
const SEEN_MS = 3_600_000;

const DISABLED_BODY = Object.freeze({ ok: false, error: 'plivo_callback_disabled' });

/** sha256 of a string as a 32-byte buffer. */
function digest(value: string): Buffer {
  return createHash('sha256').update(value, 'utf8').digest();
}

/** Constant-time key check over two 32-byte digests (no length oracle). */
function keyMatches(presented: unknown, configured: string): boolean {
  if (configured === '') return false;
  const p = typeof presented === 'string' ? presented : '';
  const equal = timingSafeEqual(digest(p), digest(configured));
  return equal && p !== '';
}

/** Read a param case-insensitively (shape of `routes/plivo-webhook.ts`); arrays are absent. */
function readParam(body: Record<string, unknown>, wantLower: string): string | undefined {
  for (const key of Object.keys(body)) {
    if (key.toLowerCase() === wantLower) {
      const v = body[key];
      return typeof v === 'string' ? v : undefined;
    }
  }
  return undefined;
}

function parseCallUuid(raw: string | undefined): string | null {
  if (raw === undefined) return null;
  const lower = raw.toLowerCase();
  return CALL_UUID_RE.test(lower) ? lower : null;
}

/** A mobile number as it is dialled inside India. */
const TRUNK_MOBILE_RE = /^0[6-9][0-9]{9}$/;

/**
 * `91XXXXXXXXXX`, `+91XXXXXXXXXX` or `0XXXXXXXXXX` (a mobile number) → `+91XXXXXXXXXX`; anything else → null.
 * The one place where a number is read: the pilot list, the match and the do-not-call check see the same person.
 */
export function parseNumber(raw: string | undefined): string | null {
  if (raw === undefined) return null;
  if (TRUNK_MOBILE_RE.test(raw)) return `+91${raw.slice(1)}`;
  const digits = raw.startsWith('+') ? raw.slice(1) : raw;
  return IN_NUMBER_DIGITS_RE.test(digits) ? `+${digits}` : null;
}

function parseDigits(raw: string | undefined): string {
  return raw !== undefined && DIGITS_RE.test(raw) ? raw : '';
}

function parseBillSeconds(raw: string | undefined): number | null {
  if (raw === undefined || !BILL_RE.test(raw)) return null;
  const n = Number(raw);
  return Number.isSafeInteger(n) ? n : null;
}

/**
 * Holds the ONE clip probe of a router for the current audio base URL
 * (amendment O3). The default router and `primePlivoCallbackAudio` share the
 * module-level holder, so the probe primed at server start is the very object
 * the routes ask. When the audio base URL changes, the old probe is stopped
 * before the new one is made: exactly one refresh timer is ever live.
 */
export interface PlivoCallbackAudioHolder {
  /** The probe for this base URL; made (and the previous one stopped) on change. */
  get(audioBaseUrl: string): RefreshingCallbackAudio;
  /** Stop the current probe and forget it. */
  stop(): void;
}

const wantedClips = (c: PhoneInboundConfig) => ({ inboundClips: c.enabled && c.unknownClips, ringClip: c.enabled && c.earlyRing });

export function createPlivoCallbackAudioHolder(make: (baseUrl: string) => RefreshingCallbackAudio =
  (baseUrl) => createCallbackAudio({ baseUrl, ...wantedClips(loadPhoneInboundConfig()) })): PlivoCallbackAudioHolder {
  let current: { readonly baseUrl: string; readonly audio: RefreshingCallbackAudio } | undefined;
  return {
    get(audioBaseUrl: string): RefreshingCallbackAudio {
      if (!current || current.baseUrl !== audioBaseUrl) {
        const old = current;
        current = undefined;
        try {
          old?.audio.stop();
        } catch {
          // a stop that throws must not keep the old object as the live one
        }
        current = { baseUrl: audioBaseUrl, audio: make(audioBaseUrl) };
      }
      return current.audio;
    },
    stop(): void {
      const old = current;
      current = undefined;
      try {
        old?.audio.stop();
      } catch {
        // nothing more to do
      }
    },
  };
}

/** Shared by the default router and `primePlivoCallbackAudio`. */
const defaultAudioHolder: PlivoCallbackAudioHolder = createPlivoCallbackAudioHolder();

export interface PlivoCallbackRouterDeps {
  config?: PlivoCallbackConfig;
  store?: PlivoCallbackStore;
  clock?: () => Date;
  /** A fixed audio double (tests): no probe is made at all. */
  audio?: CallbackAudio;
  /** Where the router keeps its probe; a fresh holder per router when absent. */
  audioHolder?: PlivoCallbackAudioHolder;
  /** Inbound calls (tests): the settings, and what stands in for the real parts. */
  inbound?: { readonly config?: PhoneInboundConfig; readonly calls?: InboundCalls; readonly load?: () => Promise<InboundCalls> };
}

/** The process's one set of real parts for inbound calls, loaded on first need. A failed load is tried again. */
let inboundWiring: Promise<import('./inbound-wiring.js').InboundWiring> | undefined;
function loadInboundWiring(): Promise<import('./inbound-wiring.js').InboundWiring> {
  if (inboundWiring === undefined) {
    const loading = import('./inbound-wiring.js').then((m) => m.createInboundWiring(loadPhoneInboundConfig()));
    inboundWiring = loading;
    loading.catch(() => { if (inboundWiring === loading) inboundWiring = undefined; });
  }
  return inboundWiring;
}

export function createPlivoCallbackRouter(deps?: PlivoCallbackRouterDeps): Router {
  const d: PlivoCallbackRouterDeps = deps ?? {};
  const router = Router();
  const logger = createLogger('plivo-callback');
  const clock = d.clock ?? (() => new Date());

  // Built on first real use only: importing this module touches nothing.
  let cachedStore: PlivoCallbackStore | undefined = d.store;
  const audioHolder: PlivoCallbackAudioHolder = d.audioHolder ?? createPlivoCallbackAudioHolder();

  function resolveConfig(): PlivoCallbackConfig {
    return d.config ?? loadPlivoCallbackConfig(process.env);
  }
  async function resolveStore(): Promise<PlivoCallbackStore> {
    if (!cachedStore) {
      // Lazy: the service client (and the env it needs) is loaded only when an
      // active, authenticated request reaches the store.
      const { supabase } = await import('../../lib/supabase.js');
      cachedStore = createPlivoCallbackStore(supabase as never);
    }
    return cachedStore;
  }
  function resolveAudio(config: PlivoCallbackConfig): CallbackAudio {
    if (d.audio) return d.audio;
    return audioHolder.get(config.audioBaseUrl);
  }
  function xmlContext(config: PlivoCallbackConfig): CallbackXmlContext {
    return {
      baseUrl: config.baseUrl,
      key: config.key,
      audioBaseUrl: config.audioBaseUrl,
      audio: resolveAudio(config),
    };
  }

  /**
   * How this process answered a call while inbound calls are on: with today's path, or by asking the
   * inbound side. A retry stays on the path of the first answer, and a hang-up after today's path needs no
   * question.
   */
  const seen = createRecent<'today' | 'asked'>(SEEN_MS);

  /** Loaded at the start already; a caller who comes sooner waits a second for it, not longer. */
  const inboundCalls = async (): Promise<InboundCalls> => {
    const ready = await withLimit(async () => d.inbound?.calls ?? await (d.inbound?.load?.()
      ?? loadInboundWiring().then((w) => w.calls)));
    if (ready === null) throw new Error('plivo_callback_inbound_not_loaded');
    return ready.value;
  };

  /**
   * The XML for a caller while inbound calls are on; null for today's path. A fault here never decides
   * anything but "today's greeting". `goOn`: the caller has heard the ringing and gets what comes after it.
   */
  async function inboundXml(
    req: { callUuid: string; from: string | null; to: string | null; startedAt: number; askedBefore: boolean },
    config: PlivoCallbackConfig, inbound: PhoneInboundConfig, goOn = false,
  ): Promise<string | null> {
    const ctx = xmlContext(config);
    let answer: Awaited<ReturnType<InboundCalls['answer']>>;
    try {
      const clipsUsable = inbound.unknownClips && ctx.audioBaseUrl !== ''
        && ctx.audio.usable('inbound_pickup') && ctx.audio.usable('inbound_unknown');
      const ring = inbound.earlyRing && ctx.audioBaseUrl !== '' && ctx.audio.usable(RING_CLIP.key);
      const calls = await inboundCalls();
      answer = goOn ? await calls.goOn(req.callUuid)
        : await calls.answer({ ...req, now: clock(), config: inbound, clipsUsable, ...(ring ? { ring } : {}) });
    } catch {
      logger.error('unknown_event', { error_category: 'plivo_callback_inbound_error' });
      return null;
    }
    switch (answer.kind) {
      case 'today':
        return null;
      case 'today_bounded': {
        const today = await withLimit(async () => (await resolveStore()).answer({
          callUuid: req.callUuid, from: req.from, to: req.to, now: clock(),
        }));
        if (today === null) throw new Error('plivo_callback_store_error');
        return today.value === null ? buildCallbackSayXml('goodbye', ctx) : buildCallbackGreetingXml(today.value.greeting, ctx);
      }
      case 'greeting':
        return buildCallbackGreetingXml(answer.greeting, ctx);
      case 'ring':
        return buildInboundRingXml(ctx, inbound.ringAnswered);
      case 'unknown_clips':
        return buildUnknownCallerXml(ctx.audioBaseUrl);
      case 'bridge': {
        const xml = buildInboundBridgeXml({
          baseUrl: config.baseUrl, key: config.key, sipUser: inbound.sipUser, sipPassword: inbound.sipPassword,
          sipSubdomain: inbound.sipSubdomain, sessionId: answer.sessionId, attemptId: answer.attemptId,
          ourLine: inbound.showOurLine ? req.to : null,
        });
        if (xml !== null) return xml;
        // Cannot happen with ids of ours. The caller hears the greeting and the attempt is ended.
        logger.error('unknown_event', { error_category: 'plivo_callback_inbound_error' });
        await (await inboundCalls()).dialResult(req.callUuid);
        return buildCallbackGreetingXml('open', ctx);
      }
      default:
        logger.warn('unknown_event', { error_category: 'plivo_callback_bad_params' });
        return buildCallbackSayXml('goodbye', ctx);
    }
  }

  /** After the hang-up is stored. Never waited for, never throws. */
  function inboundHangup(callUuid: string, config: PlivoCallbackConfig): void {
    // Without a signature anybody with the URL key could end a live call here.
    if (config.authToken === null || !(d.inbound?.config ?? loadPhoneInboundConfig()).on) return;
    const saidToday = seen.get(callUuid) === 'today';
    void inboundCalls().then((calls) => calls.hungUp(callUuid, saidToday)).catch(() => {
      logger.error('unknown_event', { error_category: 'plivo_callback_inbound_error' });
    });
  }

  const parseForm = express.urlencoded({ extended: false, limit: BODY_LIMIT });

  // The body is NEVER logged; it may carry the key (in the action URL).
  function sendXml(res: Response, xml: string): void {
    res.status(200).type('text/xml').send(xml);
  }
  function sendHangupAck(res: Response): void {
    res.status(200).json({ ok: true });
  }
  /** The "goodbye" answer of a refused step: XML on answer/digits, `{"ok":true}` on hangup. */
  function sendGoodbye(res: Response, route: RouteName, config: PlivoCallbackConfig): void {
    if (route === 'hangup') return sendHangupAck(res);
    return sendXml(res, buildCallbackSayXml('goodbye', xmlContext(config)));
  }
  function sendDisabled(res: Response): void {
    res.status(503).json(DISABLED_BODY);
  }
  function sendNotFound(res: Response): void {
    res.status(404).end();
  }

  /**
   * Gates 1 and 2, BEFORE the body is parsed: an unauthenticated caller makes
   * us do nothing but two hashes.
   */
  function gate(req: Request, res: Response, next: NextFunction): void {
    const config = resolveConfig();
    if (!config.active) return sendDisabled(res);
    if (!keyMatches(req.params.key, config.key)) {
      logger.warn('unknown_event', { error_category: 'plivo_callback_key_rejected' });
      return sendNotFound(res);
    }
    res.locals.plivoCallbackConfig = config;
    next();
  }

  /** The form parser, with its errors (too large, malformed) turned into a refused step. */
  function parseBody(route: RouteName) {
    return (req: Request, res: Response, next: NextFunction): void => {
      parseForm(req, res, (err?: unknown) => {
        if (err) {
          logger.warn('unknown_event', { error_category: 'plivo_callback_bad_params' });
          return sendGoodbye(res, route, res.locals.plivoCallbackConfig as PlivoCallbackConfig);
        }
        next();
      });
    };
  }

  /** Gate 3: the V3 signature, mandatory only while the token is provisioned. */
  function signatureOk(req: Request, route: RouteName, config: PlivoCallbackConfig): boolean {
    if (config.authToken === null) return true;
    const body = (req.body ?? {}) as Record<string, unknown>;
    const params: Record<string, string | readonly string[]> = {};
    for (const k of Object.keys(body)) {
      const v = body[k];
      if (typeof v === 'string') params[k] = v;
      else if (Array.isArray(v) && v.every((x) => typeof x === 'string')) params[k] = v as string[];
    }
    // The part after `#` that tells Plivo how long to wait: its libraries do not sign it, its documentation
    // does not say. Both forms are our own fixed addresses, so accepting either gives nobody a way in.
    const address = `${config.baseUrl}/${config.key}/${route}`;
    const wait = route === 'digits' ? '' : PLIVO_WAITS[route];
    return (wait === '' ? [address] : [address, `${address}${wait}`]).some((signedUrl) =>
      verifyPlivoSignature(config.authToken!, {
        signedUrl,
        params,
        signatureHeader: req.header(PLIVO_SIGNATURE_HEADER),
        nonceHeader: req.header(PLIVO_NONCE_HEADER),
      }).ok);
  }

  function handler(route: RouteName) {
    return async (req: Request, res: Response): Promise<void> => {
      try {
        await handle(route, req, res);
      } catch {
        // Last resort (for example an injected audio that throws while the
        // goodbye XML is built): never an unhandled rejection, never a 500.
        if (res.headersSent) return;
        logger.error('unknown_event', { error_category: 'plivo_callback_store_error' });
        if (route === 'hangup') return sendHangupAck(res);
        return sendXml(res, CALLBACK_STALE_XML);
      }
    };
  }

  async function handle(route: RouteName, req: Request, res: Response): Promise<void> {
    const startedAt = Date.now();
    const config = res.locals.plivoCallbackConfig as PlivoCallbackConfig;

    if (!signatureOk(req, route, config)) {
      logger.warn('unknown_event', { error_category: 'plivo_callback_signature_rejected' });
      if (route === 'hangup') return sendHangupAck(res);
      return sendXml(res, CALLBACK_STALE_XML);
    }

    const body = (req.body ?? {}) as Record<string, unknown>;
    const callUuid = parseCallUuid(readParam(body, 'calluuid'));
    if (callUuid === null) {
      logger.warn('unknown_event', { error_category: 'plivo_callback_bad_params' });
      return sendGoodbye(res, route, config);
    }

    try {
      if (route === 'answer') {
        const inbound = d.inbound?.config ?? loadPhoneInboundConfig();
        const before = seen.get(callUuid);
        // The reply can hold the trunk's password: only for a request whose signature was checked.
        if (inbound.on && config.authToken !== null && before !== 'today') {
          const xml = await inboundXml({
            callUuid, from: parseNumber(readParam(body, 'from')), to: parseNumber(readParam(body, 'to')), startedAt,
            askedBefore: before === 'asked',
          }, config, inbound);
          if (xml !== null) {
            seen.set(callUuid, 'asked');
            return sendXml(res, xml);
          }
        }
        if (inbound.on && seen.get(callUuid) !== 'asked') seen.set(callUuid, 'today');
      }
      if (route === 'inbound-go') {
        // No signature, so nobody was ever sent here: nothing is asked and nothing is ended.
        const xml = config.authToken === null ? null : await inboundXml({
          callUuid, from: parseNumber(readParam(body, 'from')), to: parseNumber(readParam(body, 'to')), startedAt, askedBefore: true,
        }, config, d.inbound?.config ?? loadPhoneInboundConfig(), true);
        return sendXml(res, xml ?? buildCallbackGreetingXml('open', xmlContext(config)));
      }
      if (route === 'inbound-dial-result') {
        // No signature, so no bridge was ever given out: nothing is asked and nothing is ended.
        if (config.authToken === null) return sendXml(res, buildCallbackGreetingXml('open', xmlContext(config)));
        const said = readParam(body, 'dialstatus')?.toLowerCase() ?? '';
        const cause = readParam(body, 'dialhangupcause') ?? 'none';
        logger.info('unknown_event', {
          error_type: 'plivo_callback_inbound_dial', error_category: DIAL_STATUSES.includes(said) ? said : 'other',
          phase: /^[A-Za-z_]{1,40}$/.test(cause) ? cause.toLowerCase() : 'other',
        });
        // What counts is whether they talked, not Plivo's word: the far side picks up before the bot speaks.
        const result = await (await inboundCalls()).dialResult(callUuid);
        if (result === 'answered') return sendXml(res, CALLBACK_STALE_XML);
        if (result === 'fallback') return sendXml(res, buildCallbackGreetingXml('open', xmlContext(config)));
        return sendGoodbye(res, route, config);
      }

      const store = await resolveStore();
      if (route === 'answer') {
        const answer = await store.answer({
          callUuid,
          from: parseNumber(readParam(body, 'from')),
          to: parseNumber(readParam(body, 'to')),
          now: clock(),
        });
        if (answer === null) {
          // The database refused the step's inputs as invalid.
          logger.warn('unknown_event', { error_category: 'plivo_callback_bad_params' });
          return sendGoodbye(res, route, config);
        }
        return sendXml(res, buildCallbackGreetingXml(answer.greeting, xmlContext(config)));
      }

      if (route === 'digits') {
        const answer = await store.digits({
          callUuid,
          digits: parseDigits(readParam(body, 'digits')),
          from: parseNumber(readParam(body, 'from')),
          now: clock(),
        });
        if (answer === 'stale') return sendXml(res, CALLBACK_STALE_XML);
        if (answer.outcome === 'opt_out_failed') {
          logger.warn('unknown_event', { error_category: 'plivo_callback_opt_out_failed' });
        }
        if (isCallbackOutcome(answer.outcome)) {
          logger.info('unknown_event', {
            error_type: 'plivo_callback_outcome',
            error_category: answer.outcome,
          });
        }
        return sendXml(res, buildCallbackSayXml(answer.say, xmlContext(config)));
      }

      const stored = (async () => store.hangup({
        callUuid,
        billSeconds: parseBillSeconds(readParam(body, 'billduration')),
        now: clock(),
      }))();
      // The inbound side hears of it after it is stored, or after two seconds if the database does not answer.
      const told = withLimit(() => stored, HANGUP_STORED_MS).then(() => inboundHangup(callUuid, config));
      try {
        await stored;
      } finally {
        await told;
      }
      return sendHangupAck(res);
    } catch {
      // The error is discarded: a driver error can quote the statement.
      logger.error('unknown_event', { error_category: 'plivo_callback_store_error' });
      return sendGoodbye(res, route, config);
    }
  }

  for (const route of ['answer', 'digits', 'hangup', 'inbound-go', 'inbound-dial-result'] as const) {
    router.post(`/:key/${route}`, gate, parseBody(route), handler(route));
  }

  // The catch-all: any other path or method under the mount (an empty or
  // missing key segment, an unknown sub-path, a GET) → 404, empty body, no
  // log. It never falls through to the session authentication below the
  // mount and never renders Express's HTML 404 (which repeats the path).
  router.use((_req: Request, res: Response) => sendNotFound(res));

  // An error raised before a handler (for example a key that is not valid
  // percent-encoding): the same answers, and the error is never rendered.
  router.use((_err: unknown, _req: Request, res: Response, _next: NextFunction) => {
    if (res.headersSent) return;
    if (!resolveConfig().active) return sendDisabled(res);
    logger.warn('unknown_event', { error_category: 'plivo_callback_key_rejected' });
    return sendNotFound(res);
  });

  return router;
}

/** Default router instance (production wiring; mounted by the integration package). */
export const plivoCallbackRouter: Router = createPlivoCallbackRouter({ audioHolder: defaultAudioHolder });

/**
 * Called once at server start (index.ts, inside the `listen` callback). When
 * the call-back line is active it starts the first clip probe round and arms
 * the 4-minute refresh on the SAME probe the default router plays from, so the
 * first caller after a deploy already hears the recorded voice. Not active:
 * one config read and nothing else (no log, no timer, no fetch). An empty
 * audio base URL makes a probe that never fetches and never arms a timer.
 * Never throws. `holder` is for tests only.
 */
export function primePlivoCallbackAudio(env: NodeJS.ProcessEnv = process.env,
  holder: PlivoCallbackAudioHolder = defaultAudioHolder): void {
  try {
    const config = loadPlivoCallbackConfig(env);
    if (!config.active) return;
    holder.get(config.audioBaseUrl).prime();
  } catch {
    // Start-up must never be affected by the clip probe; the routes still
    // start a round on first use.
  }
  primePhoneInbound(env);
}

/** How often the rooms are looked at for a caller's leg that was left behind. */
export const INBOUND_SWEEP_MS = 60_000;

/**
 * The start of inbound calls, only with the switch on: one log line for each setting that keeps it from
 * working; and when all of them are right, the parts loaded before the first caller needs them, and the look
 * at the rooms every minute.
 * Never throws and never waits.
 */
function primePhoneInbound(env: NodeJS.ProcessEnv): void {
  try {
    const config = loadPhoneInboundConfig(env);
    if (!config.enabled) return;
    const logger = createLogger('plivo-callback');
    const health = describePhoneInboundConfig(config);
    if (health.inbound_timing_bad) logger.error('unknown_event', { error_category: 'inbound_timing_bad' });
    if (!health.sip_ready || !health.livekit_ready || !health.agent_name_ok) {
      logger.error('unknown_event', { error_category: 'inbound_settings_bad' });
    }
    if (!health.signature_ready) logger.error('unknown_event', { error_category: 'inbound_signature_missing' });
    if (health.bad_digests > 0) logger.error('unknown_event', { error_category: 'inbound_allow_digest_bad' });
    if (!config.on) return;
    const failed = (): void => logger.error('unknown_event', { error_category: 'plivo_callback_inbound_error' });
    void loadInboundWiring().then((w) => w.start(INBOUND_SWEEP_MS)).catch(failed);
  } catch {
    // Start-up must never be affected.
  }
}
