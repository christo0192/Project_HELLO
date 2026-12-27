/**
 * whatsapp/client.ts: the one call to Meta's WhatsApp Cloud API (M050): POST /<version>/<phone id>/messages.
 *
 * Sends a template (the first message, with quick-reply payloads), plain text, or an interactive
 * message with reply buttons. Returns Meta's message id or a classified failure. Never throws, never
 * logs: the caller hashes the id at once and logs codes only. The number, the name and the words are
 * in the request body and nowhere else.
 *
 * Failure kinds (whatsapp_settle):
 *   recipient  the number cannot get it (not on WhatsApp, not a valid user): a cold question becomes
 *              undeliverable.
 *   later      not delivered now (131049 kept to protect the ecosystem, 130472 part of an experiment):
 *              a cold question is asked again the next IST day, three tries in all (F7).
 *   account    our side is wrong (token, permission, template missing or paused, spam or quality limit,
 *              payment, policy block): the sender pauses itself.
 *   transient  Meta said it is busy (429, a 5xx with an error body, a throughput code) or the
 *              connection could not be made: tried again.
 *   unknown    we cannot know whether Meta accepted it (a timeout, the connection lost after sending,
 *              a 2xx without a message id, a 5xx with no error body): a first message is never sent
 *              again by itself (F11).
 *   other      anything else.
 *
 * M052: the template is chosen by key (Christy's `warm`, `cold`; Lexy's `lexy_invite`, `lexy_reminder`).
 * Lexy's URL button has a static URL in the Meta template, so it carries no parameter; only the quick
 * reply's payload is sent, at its own index. A template with no name (the reminder without its
 * setting) is never sent: `no_template`.
 */
import type { WhatsappConfig } from './config.js';
import { bookPayload, buttonPayload, type OutgoingReply } from './render.js';
import { templateParameters, templateSpec, type WhatsappTemplateKey } from './texts.js';

export type FailureKind = 'recipient' | 'later' | 'account' | 'transient' | 'unknown' | 'other';
export type SendResult = { ok: true; messageId: string } | { ok: false; kind: FailureKind; code: string };

export type FetchLike = (url: string, init: { method: string; headers: Record<string, string>; body: string; signal: AbortSignal }) => Promise<{
  status: number;
  json(): Promise<unknown>;
}>;

export interface WhatsappClient {
  sendTemplate(to: string, key: WhatsappTemplateKey, threadId: string, firstName: string | null, jobTitle: string | null): Promise<SendResult>;
  sendReply(to: string, threadId: string, reply: OutgoingReply): Promise<SendResult>;
  /**
   * M066 (N15): mark the candidate's message read and show "typing...". One try, 2 seconds, never throws; false =
   * it did not go (nothing depends on it). `messageId` is Meta's raw id, from memory only.
   */
  showTyping?(messageId: string): Promise<boolean>;
}

/** M066: how long the ticks call may take. */
export const TYPING_TIMEOUT_MS = 2_000;

export const RECIPIENT_FAILURE_CODES: ReadonlySet<number> = new Set([131026, 131050, 131021]);
/** Not delivered now, maybe later: 131049 (ecosystem protection), 130472 (Meta experiment). */
export const LATER_FAILURE_CODES: ReadonlySet<number> = new Set([131049, 130472]);
const ACCOUNT_CODES = new Set([
  0, 3, 10, 190, 200, 368, 131031, 131042, 131045, 131048, 132000, 132001, 132005, 132007, 132012,
  132015, 132016, 132068, 132069, 133010,
]);
const TRANSIENT_CODES = new Set([1, 2, 4, 17, 341, 80007, 130429, 131000, 131016, 131056, 133004, 133005]);

export function classifyMetaError(httpStatus: number, code: number | null): { kind: FailureKind; code: string } {
  const label = code === null ? `http_${httpStatus}` : `meta_${code}`;
  if (code !== null && RECIPIENT_FAILURE_CODES.has(code)) return { kind: 'recipient', code: label };
  if (code !== null && LATER_FAILURE_CODES.has(code)) return { kind: 'later', code: label };
  if (code !== null && ACCOUNT_CODES.has(code)) return { kind: 'account', code: label };
  if (code !== null && TRANSIENT_CODES.has(code)) return { kind: 'transient', code: label };
  if (httpStatus === 401 || httpStatus === 403) return { kind: 'account', code: label };
  if (httpStatus === 429 || httpStatus >= 500) return { kind: 'transient', code: label };
  return { kind: 'other', code: label };
}

/** Errors raised before the request could reach Meta: nothing was sent, so it is safe to try again. */
const NOT_CONNECTED_CODES = new Set(['ECONNREFUSED', 'ENOTFOUND', 'EAI_AGAIN', 'UND_ERR_CONNECT_TIMEOUT', 'EHOSTUNREACH', 'ENETUNREACH']);

/** A thrown fetch error: transient when the connection was never made, otherwise unknown (F11). */
export function classifyThrown(error: unknown, aborted: boolean): { kind: FailureKind; code: string } {
  if (aborted) return { kind: 'unknown', code: 'timeout' };
  const e = error as { code?: unknown; cause?: { code?: unknown } } | null;
  const code = typeof e?.cause?.code === 'string' ? e.cause.code : typeof e?.code === 'string' ? e.code : null;
  if (code !== null && NOT_CONNECTED_CODES.has(code)) return { kind: 'transient', code: 'not_connected' };
  return { kind: 'unknown', code: 'network' };
}

/** The recipient as Meta wants it: digits only. */
function digits(e164: string): string | null {
  const d = e164.replace(/^\+/, '');
  return /^\d{8,15}$/.test(d) ? d : null;
}

/** The Meta template name for a key: the setting, else the texts.ts default; null = none (never sent). */
export function templateNameFor(config: WhatsappConfig, key: WhatsappTemplateKey): string | null {
  // M053 (challenge N1): the tap notice has NO default name; unset = never sent (`no_template`).
  if (key === 'warm_tap') return config.templateWarmTap;
  const override = key === 'warm'
    ? config.templateWarm
    : key === 'cold'
      ? config.templateCold
      : key === 'lexy_invite'
        ? config.templateLexyInvite
        : config.templateLexyReminder;
  const name = override ?? templateSpec(key).name;
  return name === '' ? null : name;
}

export function buildTemplateBody(
  config: WhatsappConfig,
  to: string,
  key: WhatsappTemplateKey,
  threadId: string,
  firstName: string | null,
  jobTitle: string | null,
): Record<string, unknown> | null {
  const t = templateSpec(key);
  const name = templateNameFor(config, key);
  if (name === null) return null;
  const [p1, p2] = templateParameters(firstName ?? '', jobTitle ?? '');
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
        // A URL button's URL is static in the template: no component. Quick replies at their own index.
        ...t.buttons.flatMap((b) => (b.type === 'quick_reply'
          ? [{
              type: 'button',
              sub_type: 'quick_reply',
              index: String(b.index),
              parameters: [{ type: 'payload', payload: buttonPayload(b.choice, threadId) }],
            }]
          : [])),
      ],
    },
  };
}

export function buildReplyBody(to: string, threadId: string, reply: OutgoingReply): Record<string, unknown> {
  if (reply.kind === 'text') {
    return { messaging_product: 'whatsapp', recipient_type: 'individual', to, type: 'text', text: { preview_url: false, body: reply.body } };
  }
  if (reply.kind === 'list') {
    // M063 pick list (Meta "Interactive list messages", checked 2026-12-24: action button <= 20, <= 10
    // sections and <= 10 rows in all, section and row titles <= 24, row id <= 200, body <= 4096). No header,
    // no footer, no row description. Every row id is our `wa1:pk<slot>:<thread>` payload (55 characters).
    return {
      messaging_product: 'whatsapp',
      recipient_type: 'individual',
      to,
      type: 'interactive',
      interactive: {
        type: 'list',
        body: { text: reply.body },
        action: {
          button: reply.button.slice(0, 20),
          sections: reply.sections.map((sec) => ({
            title: sec.title.slice(0, 24),
            rows: sec.rows.map((r) => ({ id: bookPayload('pk', r.slot, threadId), title: r.title.slice(0, 24) })),
          })),
        },
      },
    };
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
          // M063: "Yes, call then" carries its slot; every other button is today's payload byte for byte.
          reply: {
            id: b.choice === 'at' && typeof b.slot === 'string' ? bookPayload('at', b.slot, threadId) : buttonPayload(b.choice, threadId),
            title: b.label.slice(0, 20),
          },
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
      // Accepted with no id: it may have gone out (F11).
      if (res.status >= 200 && res.status < 300) return { ok: false, kind: 'unknown', code: 'no_message_id' };
      // A 5xx with no error body is not a clear "busy": it may have gone out (F11).
      const errorBody = p.error !== null && typeof p.error === 'object';
      if (res.status >= 500 && !errorBody) return { ok: false, kind: 'unknown', code: `http_${res.status}` };
      return { ok: false, ...classifyMetaError(res.status, code) };
    } catch (error) {
      return { ok: false, ...classifyThrown(error, controller.signal.aborted) };
    } finally {
      clearTimeout(timer);
    }
  }

  return {
    async sendTemplate(to, key, threadId, firstName, jobTitle) {
      const d = digits(to);
      if (d === null) return { ok: false, kind: 'recipient', code: 'bad_number' };
      const body = buildTemplateBody(config, d, key, threadId, firstName, jobTitle);
      if (body === null) return { ok: false, kind: 'other', code: 'no_template' };
      return post(body);
    },
    async sendReply(to, threadId, reply) {
      const d = digits(to);
      if (d === null) return { ok: false, kind: 'recipient', code: 'bad_number' };
      return post(buildReplyBody(d, threadId, reply));
    },
    async showTyping(messageId) {
      if (config.accessToken === null || config.phoneNumberId === null || messageId === '') return false;
      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), Math.min(timeoutMs, TYPING_TIMEOUT_MS));
      timer.unref?.();
      try {
        const res = await doFetch(`${config.baseUrl}/${config.graphVersion}/${config.phoneNumberId}/messages`, {
          method: 'POST',
          headers: { authorization: `Bearer ${config.accessToken}`, 'content-type': 'application/json' },
          body: JSON.stringify({ messaging_product: 'whatsapp', status: 'read', message_id: messageId, typing_indicator: { type: 'text' } }),
          signal: controller.signal,
        });
        return res.status >= 200 && res.status < 300;
      } catch {
        return false;
      } finally {
        clearTimeout(timer);
      }
    },
  };
}
