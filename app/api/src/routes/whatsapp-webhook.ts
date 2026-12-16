/**
 * routes/whatsapp-webhook.ts: Meta's WhatsApp webhook (M050, ruling W3).
 *
 * Mounted before staff auth (like the Ashby, LiveKit, Plivo and Recall webhooks): its trust boundary
 * is Meta's HMAC (X-Hub-Signature-256 over the exact raw bytes, keyed with the app secret), not a
 * session.
 *
 *   GET  /webhook  the subscription handshake: hub.mode=subscribe and our verify token (compared in
 *                  constant time) answer hub.challenge; anything else 403. Needs only the verify
 *                  token (W3, F14); without it: 404.
 *   POST /webhook  DARK (app secret or our phone number id unset, F14): 200 `{status:'disabled'}` without reading
 *                  the body. Otherwise: raw body up to 256 KiB, signature checked before parsing (401
 *                  on a bad one), then the replies and button taps go to the database in one call
 *                  (whatsapp_record_inbound: receipts, the words kept, every state change a tap or a
 *                  code list allows, in one transaction) and delivery statuses in a second
 *                  (whatsapp_apply_statuses). Both are idempotent, so when either fails we answer 500
 *                  and Meta sends it again: a STOP is never lost.
 *
 * Works whenever the app secret and our phone number id are set, independent of WHATSAPP_ENABLED and
 * of the pause, so a STOP always acts. Only entries for our own number id are read. Never logs or returns a body, a number, a word or a Meta id: codes and counts only.
 */
import { timingSafeEqual } from 'node:crypto';
import express, { Router, type NextFunction, type Request, type Response } from 'express';
import type { SupabaseClient } from '@supabase/supabase-js';
import { verifyAshbySignature } from '../integrations/ashby/webhook-verify.js';
import {
  loadWhatsappConfig,
  whatsappHandshakeActive,
  whatsappWebhookActive,
  type WhatsappConfig,
} from '../integrations/whatsapp/config.js';
import { parseWebhook } from '../integrations/whatsapp/inbound.js';
import { createSupabaseWhatsappStore, type WhatsappStore } from '../integrations/whatsapp/store.js';
import { createLogger } from '../lib/logger.js';
import { supabase } from '../lib/supabase.js';

export const WHATSAPP_WEBHOOK_MAX_BYTES = 256 * 1024;
const INBOUND_CHUNK = 100;
const STATUS_CHUNK = 200;

export interface WhatsappWebhookDeps {
  config?: () => WhatsappConfig;
  store?: () => WhatsappStore;
  clock?: () => Date;
}

function sameSecret(given: unknown, expected: string): boolean {
  if (typeof given !== 'string' || given.length === 0 || given.length > 512) return false;
  const a = Buffer.from(given, 'utf8');
  const b = Buffer.from(expected, 'utf8');
  return a.length === b.length && timingSafeEqual(a, b);
}

export function createWhatsappWebhookRouter(deps: WhatsappWebhookDeps = {}): Router {
  const config = deps.config ?? (() => loadWhatsappConfig(process.env));
  const clock = deps.clock ?? (() => new Date());
  let lazyStore: WhatsappStore | null = null;
  const store = deps.store ?? (() => {
    if (lazyStore === null) {
      // Built on first use, so a dark webhook never builds it.
      lazyStore = createSupabaseWhatsappStore(supabase as unknown as SupabaseClient);
    }
    return lazyStore;
  });
  const logger = createLogger('whatsapp_webhook');
  const router = Router();

  router.get('/webhook', (req: Request, res: Response) => {
    const c = config();
    if (!whatsappHandshakeActive(c)) {
      res.status(404).end();
      return;
    }
    const mode = req.query['hub.mode'];
    const token = req.query['hub.verify_token'];
    const challenge = req.query['hub.challenge'];
    if (mode === 'subscribe' && sameSecret(token, c.verifyToken!) && typeof challenge === 'string' && /^[A-Za-z0-9_-]{1,128}$/.test(challenge)) {
      res.status(200).type('text/plain').send(challenge);
      return;
    }
    res.status(403).end();
  });

  router.post(
    '/webhook',
    (_req: Request, res: Response, next: NextFunction) => {
      // Dark: answer before any byte of the body is read.
      if (!whatsappWebhookActive(config())) {
        res.status(200).json({ status: 'disabled' });
        return;
      }
      next();
    },
    express.raw({ type: '*/*', limit: WHATSAPP_WEBHOOK_MAX_BYTES }),
    async (req: Request, res: Response) => {
      const c = config();
      const raw: Buffer = Buffer.isBuffer(req.body) ? req.body : Buffer.alloc(0);
      const verdict = verifyAshbySignature(raw, req.get('x-hub-signature-256'), c.appSecret!, { maxBytes: WHATSAPP_WEBHOOK_MAX_BYTES });
      if (!verdict.ok) {
        logger.warn('unknown_event', { error_category: 'whatsapp_webhook_rejected', error_type: verdict.reason });
        res.status(401).json({ status: 'rejected' });
        return;
      }
      let body: unknown;
      try {
        body = JSON.parse(raw.toString('utf8'));
      } catch {
        res.status(400).json({ status: 'bad_json' });
        return;
      }
      const parsed = parseWebhook(body, c.phoneNumberId);
      const now = clock().toISOString();
      try {
        for (let i = 0; i < parsed.messages.length; i += INBOUND_CHUNK) {
          const r = await store().recordInbound(parsed.messages.slice(i, i + INBOUND_CHUNK), c.chatEnabled, now);
          if (r.status !== 'ok') throw new Error('inbound');
        }
        for (let i = 0; i < parsed.statuses.length; i += STATUS_CHUNK) {
          const r = await store().applyStatuses(parsed.statuses.slice(i, i + STATUS_CHUNK), now);
          if (r.status !== 'ok') throw new Error('statuses');
        }
      } catch {
        logger.warn('unknown_event', { error_category: 'whatsapp_webhook_store_failed' });
        res.status(500).json({ status: 'retry' });
        return;
      }
      res.status(200).json({ status: 'ok' });
    },
  );

  // Body too large or unreadable: never echo the error.
  router.use((err: unknown, _req: Request, res: Response, _next: NextFunction) => {
    const status = typeof (err as { status?: unknown })?.status === 'number' ? (err as { status: number }).status : 400;
    res.status(status === 413 ? 413 : 400).json({ status: 'bad_request' });
  });

  return router;
}

export const whatsappWebhookRouter = createWhatsappWebhookRouter();
