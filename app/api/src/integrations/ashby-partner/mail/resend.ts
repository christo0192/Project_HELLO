/**
 * ashby-partner/mail/resend.ts — the Resend adapter of the HIKU mail port (M042 part B, S2).
 *
 * Written against Resend's API reference as read on 2026-12-08 (sources in the S2 notes):
 *   send     POST https://api.resend.com/emails, `Authorization: Bearer <key>`, JSON
 *            { from, to: [one address], subject, html, text, tags }, answer { id }.
 *            `Idempotency-Key` header (unique per request, kept 24 hours): a retry after a lost answer
 *            with the same key cannot send twice inside that window.
 *   status   GET https://api.resend.com/emails/{id} -> `last_event`. NOTE: a "sending access" key gets
 *            401 restricted_api_key here; status() then answers null.
 *   tracking open and click tracking are per DOMAIN (off by default); the send API has no per-message
 *            option, so none is sent. The owner keeps both off in the domain settings.
 *
 * Status mapping: 2xx with a usable id -> ok; 2xx without one -> outcome_unknown (never resent);
 * 401/403 -> provider_auth; 422 -> invalid_recipient; 409 concurrent_idempotent_requests ->
 * provider_unavailable (retry); 409 otherwise (a different body under the same key) -> outcome_unknown;
 * 429 -> rate_limited (+ retry-after seconds); 5xx, timeout, network -> provider_unavailable;
 * anything else -> provider_rejected.
 *
 * The origin is a constant: no URL is ever taken from input. `redirect: 'error'`, 10 s timeout, the
 * answer read up to 64 KB. A test transport is accepted only when NODE_ENV is `test`. Nothing here
 * logs; no provider text, key, address or body leaves this file (closed codes only).
 */

import type { DeliveryEvent, HikuMailMessage, HikuMailPort, HikuMailSendResult } from './port.js';
import { MAIL_TAG_PATTERN, PROVIDER_MESSAGE_ID_PATTERN } from './port.js';

export const RESEND_API_ORIGIN = 'https://api.resend.com';
const TIMEOUT_MS = 10_000;
const MAX_ANSWER_BYTES = 64 * 1024;
const RESEND_ID_PATTERN = /^[A-Za-z0-9-]{1,128}$/;

/** The fetch-shaped transport. Production uses the global `fetch`. */
export type MailTransport = (url: string, init: RequestInit) => Promise<Response>;

export interface ResendAdapterOptions {
  apiKey: string;
  from: string;
  /** Tests only (refused unless NODE_ENV is `test`). */
  transport?: MailTransport;
  /** Overrides the 10 s timeout (tests). */
  timeoutMs?: number;
  nodeEnv?: string | undefined;
}

async function readBounded(res: Response): Promise<unknown> {
  try {
    const body = res.body;
    if (!body) return null;
    const reader = body.getReader();
    const chunks: Uint8Array[] = [];
    let total = 0;
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      total += value.byteLength;
      if (total > MAX_ANSWER_BYTES) {
        await reader.cancel().catch(() => undefined);
        return null;
      }
      chunks.push(value);
    }
    return JSON.parse(Buffer.concat(chunks).toString('utf8')) as unknown;
  } catch {
    return null;
  }
}

function retryAfterSeconds(res: Response): number | undefined {
  const raw = res.headers.get('retry-after') ?? res.headers.get('ratelimit-reset');
  if (raw === null || !/^[0-9]{1,6}$/.test(raw.trim())) return undefined;
  const n = Number(raw.trim());
  return n >= 0 ? n : undefined;
}

function errorName(body: unknown): string | null {
  if (!body || typeof body !== 'object') return null;
  const name = (body as { name?: unknown }).name;
  return typeof name === 'string' && /^[a-z_]{1,64}$/.test(name) ? name : null;
}

export function mapResendSendStatus(status: number, body: unknown, retryAfterSec?: number): HikuMailSendResult {
  if (status >= 200 && status < 300) {
    const id = body && typeof body === 'object' ? (body as { id?: unknown }).id : undefined;
    return typeof id === 'string' && PROVIDER_MESSAGE_ID_PATTERN.test(id)
      ? { ok: true, providerMessageId: id }
      : { ok: false, code: 'outcome_unknown', retryable: false };
  }
  if (status === 401 || status === 403) return { ok: false, code: 'provider_auth', retryable: false };
  if (status === 422) return { ok: false, code: 'invalid_recipient', retryable: false };
  if (status === 409) {
    return errorName(body) === 'concurrent_idempotent_requests'
      ? { ok: false, code: 'provider_unavailable', retryable: true }
      : { ok: false, code: 'outcome_unknown', retryable: false };
  }
  if (status === 429) {
    return retryAfterSec === undefined
      ? { ok: false, code: 'rate_limited', retryable: true }
      : { ok: false, code: 'rate_limited', retryable: true, retryAfterSec };
  }
  if (status >= 500) return { ok: false, code: 'provider_unavailable', retryable: true };
  return { ok: false, code: 'provider_rejected', retryable: false };
}

const EVENTS: Record<string, DeliveryEvent> = {
  delivered: 'delivered',
  delivery_delayed: 'delayed',
  bounced: 'bounced',
  complained: 'complained',
};

export function createResendMailPort(options: ResendAdapterOptions): HikuMailPort {
  const nodeEnv = Object.prototype.hasOwnProperty.call(options, 'nodeEnv') ? options.nodeEnv : process.env.NODE_ENV;
  if (options.transport !== undefined && nodeEnv !== 'test') {
    throw new Error('hiku_mail_test_transport_refused');
  }
  const transport: MailTransport = options.transport ?? ((url, init) => fetch(url, init));
  const timeoutMs = options.timeoutMs ?? TIMEOUT_MS;
  const auth = `Bearer ${options.apiKey}`;

  return {
    provider: 'resend',

    async send(message: HikuMailMessage): Promise<HikuMailSendResult> {
      if (message.tags.some((t) => !MAIL_TAG_PATTERN.test(t.name) || !MAIL_TAG_PATTERN.test(t.value))
          || !/^[A-Za-z0-9_-]{1,256}$/.test(message.idempotencyKey)) {
        return { ok: false, code: 'provider_rejected', retryable: false };
      }
      let res: Response;
      try {
        res = await transport(`${RESEND_API_ORIGIN}/emails`, {
          method: 'POST',
          headers: {
            Authorization: auth,
            'Content-Type': 'application/json',
            'Idempotency-Key': message.idempotencyKey,
          },
          body: JSON.stringify({
            from: options.from,
            to: [message.to],
            subject: message.subject,
            html: message.html,
            text: message.text,
            tags: message.tags.map((t) => ({ name: t.name, value: t.value })),
          }),
          redirect: 'error',
          signal: AbortSignal.timeout(timeoutMs),
        });
      } catch {
        // Timeout, network, refused redirect: the provider may or may not have the message; the retry
        // carries the same idempotency key.
        return { ok: false, code: 'provider_unavailable', retryable: true };
      }
      const body = await readBounded(res);
      return mapResendSendStatus(res.status, body, res.status === 429 ? retryAfterSeconds(res) : undefined);
    },

    async status(providerMessageId: string): Promise<DeliveryEvent | null> {
      if (typeof providerMessageId !== 'string' || !RESEND_ID_PATTERN.test(providerMessageId)) return null;
      try {
        const res = await transport(`${RESEND_API_ORIGIN}/emails/${providerMessageId}`, {
          method: 'GET',
          headers: { Authorization: auth },
          redirect: 'error',
          signal: AbortSignal.timeout(timeoutMs),
        });
        if (res.status !== 200) {
          await res.body?.cancel().catch(() => undefined);
          return null;
        }
        const body = await readBounded(res);
        const last = body && typeof body === 'object' ? (body as { last_event?: unknown }).last_event : undefined;
        return typeof last === 'string' && Object.hasOwn(EVENTS, last) ? EVENTS[last]! : null;
      } catch {
        return null;
      }
    },
  };
}
