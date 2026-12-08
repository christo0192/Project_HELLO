/**
 * ashby-partner/mail/port.ts — the HIKU mail port (M042 part B, S2; design 4.3).
 *
 * One message, one recipient, through a provider's JSON API: never raw SMTP, never a header built from
 * candidate or job text. The sender is the operator-set `HIKU_MAIL_FROM` the adapter holds; the subject
 * holds only the operator-set company name (render.ts). `tags` carries only ids (the outbox id).
 *
 * The adapter is chosen once per call by `HIKU_MAIL_PROVIDER` (`createHikuMailPort`); changing provider
 * is one new adapter file and one variable.
 */

/** Closed failure codes. Nothing else ever reaches a row or a log. */
export const MAIL_FAILURE_CODES = [
  'provider_auth',
  'invalid_recipient',
  'rate_limited',
  'provider_unavailable',
  'provider_rejected',
  'render_refused',
  'config_missing',
  'outcome_unknown',
] as const;
export type MailFailureCode = (typeof MAIL_FAILURE_CODES)[number];

export type DeliveryEvent = 'delivered' | 'delayed' | 'bounced' | 'complained';

export interface HikuMailMessage {
  /** Sent as the provider's idempotency key: `hiku-<outbox id>` for an invitation. */
  idempotencyKey: string;
  /** Exactly one address. */
  to: string;
  subject: string;
  html: string;
  text: string;
  /** Ids only (letters, digits, `_`, `-`). */
  tags: ReadonlyArray<{ name: string; value: string }>;
}

export type HikuMailSendResult =
  | { ok: true; providerMessageId: string }
  | { ok: false; code: MailFailureCode; retryable: boolean; retryAfterSec?: number };

export interface HikuMailPort {
  /** The provider word stored on the outbox row. */
  readonly provider: 'resend' | 'fake';
  send(message: HikuMailMessage): Promise<HikuMailSendResult>;
  /** The newest delivery event of a sent message, or null (unknown, not final, or not readable). */
  status?(providerMessageId: string): Promise<DeliveryEvent | null>;
}

/** A provider message id the outbox accepts (`chk_partner_mail_outbox_msgid`). */
export const PROVIDER_MESSAGE_ID_PATTERN = /^[A-Za-z0-9._:@<>-]{1,128}$/;

/** Tag names and values the providers accept (Resend: ASCII letters, digits, `_`, `-`, at most 256). */
export const MAIL_TAG_PATTERN = /^[A-Za-z0-9_-]{1,256}$/;
