/**
 * whatsapp/client.ts: the one call to Meta's WhatsApp Cloud API (M050): POST /<version>/<phone id>/messages.
 *
 * Sends a template (the first message, with quick-reply payloads), plain text, or an interactive
 * message with reply buttons. Returns Meta's message id or a classified failure. Never throws, never
 * logs: the caller hashes the id at once and logs codes only. The number, the name and the words are
 * in the request body and nowhere else.
 *
 * Failure kinds (whatsapp_settle):
 *   recipient  the number cannot get it (not on WhatsApp, stopped marketing messages, not delivered to
 *              keep the ecosystem healthy): a cold question becomes undeliverable.
 *   account    our side is wrong (token, permission, template missing or paused, spam or quality limit,
 *              payment, policy block): the sender pauses itself.
 *   transient  Meta busy or down, a rate limit, a timeout, a network error: tried again.
 *   other      anything else.
 */
import type { WhatsappConfig } from './config.js';
import { buttonPayload, type OutgoingReply } from './render.js';
import { templateFor, templateParameters, type WhatsappLane } from './texts.js';

export type FailureKind = 'recipient' | 'account' | 'transient' | 'other';
export type SendResult = { ok: true; messageId: string } | { ok: false; kind: FailureKind; code: string };

export type FetchLike = (url: string, init: { method: string; headers: Record<string, string>; body: string; signal: AbortSignal }) => Promise<{
  status: number;
  json(): Promise<unknown>;
}>;

export interface WhatsappClient {
  sendTemplate(to: string, lane: WhatsappLane, threadId: string, firstName: string | null, jobTitle: string | null): Promise<SendResult>;
  sendReply(to: string, threadId: string, reply: OutgoingReply): Promise<SendResult>;
}

export const RECIPIENT_FAILURE_CODES: ReadonlySet<number> = new Set([131026, 131049, 131050, 131021, 130472]);
const ACCOUNT_CODES = new Set([
  0, 3, 10, 190, 200, 368, 131031, 131042, 131045, 131048, 132000, 132001, 132005, 132007, 132012,
  132015, 132016, 132068, 132069, 133010,
]);
const TRANSIENT_CODES = new Set([1, 2, 4, 17, 341, 80007, 130429, 131000, 131016, 131056, 133004, 133005]);

export function classifyMetaError(httpStatus: number, code: number | null): { kind: FailureKind; code: string } {
  const label = code === null ? `http_${httpStatus}` : `meta_${code}`;
  if (code !== null && RECIPIENT_FAILURE_CODES.has(code)) return { kind: 'recipient', code: label };
  if (code !== null && ACCOUNT_CODES.has(code)) return { kind: 'account', code: label };
  if (code !== null && TRANSIENT_CODES.has(code)) return { kind: 'transient', code: label };
  if (httpStatus === 401 || httpStatus === 403) return { kind: 'account', code: label };
  if (httpStatus === 429 || httpStatus >= 500) return { kind: 'transient', code: label };
  return { kind: 'other', code: label };
}

/** The recipient as Meta wants it: digits only. */
function digits(e164: string): string | null {
  const d = e164.replace(/^\+/, '');
  return /^\d{8,15}$/.test(d) ? d : null;
}

export function buildTemplateBody(
  config: WhatsappConfig,
  to: string,
  lane: WhatsappLane,
  threadId: string,
  firstName: string | null,
  jobTitle: string | null,
): Record<string, unknown> {
  const t = templateFor(lane);
  const [p1, p2] = templateParameters(firstName ?? '', jobTitle ?? '');
  const name = (lane === 'warm' ? config.templateWarm : config.templateCold) ?? t.name;
  return {
    messaging_product: 'whatsapp',
    recipient_type: 'individual',
    to,
    type: 'template',
    template: {
      name,
      language: { code: config.templateLang ?? t.language },
      components: [
        { type: 'body', parameters: [{ type: 'text', text: p1 }, { type: 'text', text: p2 }] },
        ...t.buttons.map((b, i) => ({
          type: 'button',
          sub_type: 'quick_reply',
          index: String(i),
          parameters: [{ type: 'payload', payload: buttonPayload(b.choice, threadId) }],
        })),
      ],
    },
  };
}

export function buildReplyBody(to: string, threadId: string, reply: OutgoingReply): Record<string, unknown> {
  if (reply.kind === 'text') {
    return { messaging_product: 'whatsapp', recipient_type: 'individual', to, type: 'text', text: { preview_url: false, body: reply.body } };
  }
  return {
    messaging_product: 'whatsapp',
    recipient_type: 'individual',
    to,
    type: 'interactive',
    interactive: {
      type: 'button',
      body: { text: reply.body },
      action: {
        buttons: reply.buttons.map((b) => ({
          type: 'reply',
          reply: { id: buttonPayload(b.choice, threadId), title: b.label.slice(0, 20) },
        })),
      },
    },
  };
}

export function createWhatsappClient(
  config: WhatsappConfig,
  deps: { fetch?: FetchLike; timeoutMs?: number } = {},
): WhatsappClient {
  const doFetch: FetchLike = deps.fetch ?? (globalThis.fetch as unknown as FetchLike);
  const timeoutMs = deps.timeoutMs ?? 10_000;

  async function post(body: Record<string, unknown>): Promise<SendResult> {
    if (config.accessToken === null || config.phoneNumberId === null) return { ok: false, kind: 'account', code: 'not_configured' };
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    try {
      const res = await doFetch(`${config.baseUrl}/${config.graphVersion}/${config.phoneNumberId}/messages`, {
        method: 'POST',
        headers: { authorization: `Bearer ${config.accessToken}`, 'content-type': 'application/json' },
        body: JSON.stringify(body),
        signal: controller.signal,
      });
      let parsed: unknown = null;
      try {
        parsed = await res.json();
      } catch {
        parsed = null;
      }
      const p = (parsed ?? {}) as { messages?: { id?: unknown }[]; error?: { code?: unknown } };
      const id = Array.isArray(p.messages) ? p.messages[0]?.id : undefined;
      if (res.status >= 200 && res.status < 300 && typeof id === 'string' && id.length > 0 && id.length <= 256) {
        return { ok: true, messageId: id };
      }
      const code = typeof p.error?.code === 'number' && Number.isInteger(p.error.code) ? p.error.code : null;
      if (res.status >= 200 && res.status < 300) return { ok: false, kind: 'other', code: 'no_message_id' };
      return { ok: false, ...classifyMetaError(res.status, code) };
    } catch {
      return { ok: false, kind: 'transient', code: controller.signal.aborted ? 'timeout' : 'network' };
    } finally {
      clearTimeout(timer);
    }
  }

  return {
    async sendTemplate(to, lane, threadId, firstName, jobTitle) {
      const d = digits(to);
      if (d === null) return { ok: false, kind: 'recipient', code: 'bad_number' };
      return post(buildTemplateBody(config, d, lane, threadId, firstName, jobTitle));
    },
    async sendReply(to, threadId, reply) {
      const d = digits(to);
      if (d === null) return { ok: false, kind: 'recipient', code: 'bad_number' };
      return post(buildReplyBody(d, threadId, reply));
    },
  };
}
