/**
 * plivo-callback/router.ts — the call-back line's public webhook (M064).
 *
 *   POST /api/integrations/plivo-callback/:key/answer   (Plivo answer_url)
 *   POST /api/integrations/plivo-callback/:key/digits   (the GetDigits action)
 *   POST /api/integrations/plivo-callback/:key/hangup   (Plivo hangup_url)
 *
 * Someone rings one of our caller numbers back. Plivo asks /answer what to do;
 * we answer with a recorded greeting in Christy's voice and one key press
 * (1 = call me back through the normal dialler, 9 = stop calls, confirmed by a
 * second 9). No AI agent is on this call. Mounted by the integration package
 * ABOVE the authentication middleware: Plivo sends no session.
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
 *      no store call. Not provisioned → the key alone authenticates.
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
import { loadPlivoCallbackConfig, type PlivoCallbackConfig } from './config.js';
import { createCallbackAudio, type CallbackAudio, type RefreshingCallbackAudio } from './audio.js';
import {
  createPlivoCallbackStore,
  isCallbackOutcome,
  type PlivoCallbackStore,
} from './stores.js';
import {
  buildCallbackGreetingXml,
  buildCallbackSayXml,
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

type RouteName = 'answer' | 'digits' | 'hangup';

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

/** `91XXXXXXXXXX` or `+91XXXXXXXXXX` → `+91XXXXXXXXXX`; anything else → null. */
function parseNumber(raw: string | undefined): string | null {
  if (raw === undefined) return null;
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

export function createPlivoCallbackAudioHolder(make: (baseUrl: string) => RefreshingCallbackAudio =
  (baseUrl) => createCallbackAudio({ baseUrl })): PlivoCallbackAudioHolder {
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
    const verdict = verifyPlivoSignature(config.authToken, {
      signedUrl: `${config.baseUrl}/${config.key}/${route}`,
      params,
      signatureHeader: req.header(PLIVO_SIGNATURE_HEADER),
      nonceHeader: req.header(PLIVO_NONCE_HEADER),
    });
    return verdict.ok;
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

      await store.hangup({
        callUuid,
        billSeconds: parseBillSeconds(readParam(body, 'billduration')),
        now: clock(),
      });
      return sendHangupAck(res);
    } catch {
      // The error is discarded: a driver error can quote the statement.
      logger.error('unknown_event', { error_category: 'plivo_callback_store_error' });
      return sendGoodbye(res, route, config);
    }
  }

  for (const route of ['answer', 'digits', 'hangup'] as const) {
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
}
