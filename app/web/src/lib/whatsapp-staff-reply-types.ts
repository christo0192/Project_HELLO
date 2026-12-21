/**
 * COPY of app/api/src/routes/whatsapp-staff-reply-types.ts (M054), kept word for word below this header so
 * the web and the API agree on the JSON. When the API file changes, copy it again. Types only.
 */
/**
 * routes/whatsapp-staff-reply-types.ts: the JSON of the TA reply API (M054, routes/whatsapp-staff-reply.ts).
 * The web copy (app/web/src/lib/whatsapp-staff-reply-types.ts, slice B) must stay identical.
 */

/** Why the reply box is closed, first that applies. */
export type WhatsappStaffReplyBlock =
  | 'not_connected'
  | 'off'
  | 'paused'
  | 'dsar_hold'
  | 'opted_out'
  | 'number_changed'
  | 'window_closed'
  | 'bot_replying';

/** What is wrong with the typed text (422). */
export type WhatsappStaffReplyTextCode = 'empty' | 'too_long' | 'bad_characters' | 'link_not_allowed' | 'contact_in_text';

/** Every `code` a refused send can carry. */
export type WhatsappStaffReplyRefusal =
  | WhatsappStaffReplyBlock
  | WhatsappStaffReplyTextCode
  | 'stale_view'
  | 'rate_limited_thread'
  | 'rate_limited_you';

/** GET /api/whatsapp/conversations/:threadId/reply-state */
export interface WhatsappStaffReplyState {
  /** may_send, the database's rules and a WhatsApp sender, all at once. */
  can_reply: boolean;
  /** Why not; null when can_reply, or when only may_send is false. */
  code: WhatsappStaffReplyBlock | null;
  /** The caller's role may reply (interviewer and up). */
  may_send: boolean;
  switch_on: boolean;
  bot: 'christy' | 'lexy';
  /** The candidate's last message; null when they never wrote. */
  last_inbound_at: string | null;
  /** The last moment a reply is accepted (24 hours after last_inbound_at, less a small margin). */
  window_open_until: string | null;
  /** The bot stays quiet on this chat until then (after a TA's reply); null when it is not quiet. */
  quiet_until: string | null;
  bot_quiet: boolean;
}

/** POST /api/whatsapp/conversations/:threadId/reply body. */
export interface WhatsappStaffReplyRequest {
  /** 1 to 1000 characters after trimming. */
  text: string;
  /** A fresh UUID per message typed; the same one again on a retry of the same text. */
  client_key: string;
  /** The `at` of the newest message the panel shows, sent back exactly as received. */
  seen_until: string;
}

/** POST /api/whatsapp/conversations/:threadId/reply, 200. */
export interface WhatsappStaffReplySendResult {
  status: 'ok';
  message_id: string | null;
  /** The same client_key was already sent: nothing new was queued. */
  duplicate: boolean;
  quiet_until: string | null;
}

/** POST /api/whatsapp/conversations/:threadId/handback, 200. */
export interface WhatsappStaffHandbackResult {
  status: 'ok';
  /** False when the bot was not quiet. */
  changed: boolean;
}

/** GET /api/whatsapp/staff-reply/settings */
export interface WhatsappStaffReplySettings {
  on: boolean;
  version: number;
  /** A WhatsApp sender is configured. */
  can_send: boolean;
}

/** POST /api/whatsapp/staff-reply/switch, 200. */
export interface WhatsappStaffReplySwitchResult {
  status: 'ok';
  version: number;
}

export interface WhatsappStaffReplyError {
  error: 'invalid_request' | 'not_found' | 'refused' | 'version_conflict' | 'whatsapp_read_error' | 'whatsapp_write_error';
  code?: WhatsappStaffReplyRefusal;
  version?: number;
}
