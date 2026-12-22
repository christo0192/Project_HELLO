/**
 * whatsapp/inbound.ts: turn a verified Meta webhook body into what the database takes (M050).
 *
 * Every Meta id and every number is hashed here (sha256 hex): the number as `+<digits>`, the same way
 * the database hashes candidates.phone_e164, so a reply finds its thread without the number ever being
 * stored. Typed words are classified by the code lists (classify.ts, W10); a button is read from our
 * own payload (`wa1:<choice>:<thread>`). Only typed words and a button's label travel on, and only
 * into whatsapp_chat_messages (W14).
 *
 * Pure: no I/O, never throws.
 */
import { asksForCall, asksForCallNow, classifyInbound } from './classify.js';
import { parseButtonPayload } from './render.js';
import { sha256Hex } from './sender.js';
import type { InboundItem, StatusItem } from './store.js';
import { LATER_FAILURE_CODES, RECIPIENT_FAILURE_CODES } from './client.js';

const MEDIA = new Set(['image', 'audio', 'video', 'document', 'sticker', 'location', 'contacts', 'voice']);

function obj(v: unknown): Record<string, unknown> | null {
  return v !== null && typeof v === 'object' && !Array.isArray(v) ? (v as Record<string, unknown>) : null;
}
function arr(v: unknown): unknown[] {
  return Array.isArray(v) ? v : [];
}
function str(v: unknown, max: number): string | null {
  return typeof v === 'string' && v.length > 0 && v.length <= max ? v : null;
}

function isoFromSeconds(v: unknown): string | null {
  const s = typeof v === 'string' && /^\d{9,11}$/.test(v) ? Number(v) : typeof v === 'number' ? v : NaN;
  if (!Number.isFinite(s)) return null;
  const d = new Date(s * 1000);
  return Number.isNaN(d.getTime()) ? null : d.toISOString();
}

export interface ParsedWebhook {
  messages: InboundItem[];
  statuses: StatusItem[];
  /** Entries for a number that is not ours, or every entry when our number id is not set (ignored). */
  foreign: number;
}

export function parseWebhook(body: unknown, ownPhoneNumberId: string | null): ParsedWebhook {
  const out: ParsedWebhook = { messages: [], statuses: [], foreign: 0 };
  const root = obj(body);
  if (root === null || root.object !== 'whatsapp_business_account') return out;
  for (const entry of arr(root.entry)) {
    for (const change of arr(obj(entry)?.changes)) {
      const c = obj(change);
      if (c === null || c.field !== 'messages') continue;
      const value = obj(c.value);
      if (value === null) continue;
      const phoneId = str(obj(value.metadata)?.phone_number_id, 64);
      // Never act on another number's messages (F14): with no number id of our own, nothing is ours.
      if (ownPhoneNumberId === null || phoneId !== ownPhoneNumberId) {
        out.foreign += 1;
        continue;
      }
      for (const raw of arr(value.messages)) {
        const item = parseMessage(obj(raw));
        if (item !== null) out.messages.push(item);
      }
      for (const raw of arr(value.statuses)) {
        const item = parseStatus(obj(raw));
        if (item !== null) out.statuses.push(item);
      }
    }
  }
  return out;
}

function parseMessage(m: Record<string, unknown> | null): InboundItem | null {
  if (m === null) return null;
  const id = str(m.id, 256);
  const from = str(m.from, 20);
  const at = isoFromSeconds(m.timestamp);
  if (id === null || from === null || !/^\d{8,15}$/.test(from) || at === null) return null;
  const base: InboundItem = { mid_sha: sha256Hex(id), from_sha: sha256Hex(`+${from}`), kind: 'other', at };
  const ctx = str(obj(m.context)?.id, 256);
  if (ctx !== null) base.context_sha = sha256Hex(ctx);
  const type = str(m.type, 32);
  if (type === 'text') {
    const text = str(obj(m.text)?.body, 4096);
    if (text === null) return base;
    const cls = classifyInbound(text);
    // M052 F8: a yes that asks for a call goes to Lexy's chat, not the link (Christy reads only `class`).
    // M053: a typed "call me now" keeps its class and adds `tap: true` (the 0230 map acts on it only while
    // the tap switch is on; off, the class alone decides, as today).
    return {
      ...base,
      kind: 'text',
      text: text.slice(0, 2000),
      class: cls,
      ...(cls === 'yes' && asksForCall(text) ? { call_ask: true } : {}),
      ...(asksForCallNow(text) ? { tap: true as const } : {}),
    };
  }
  if (type === 'button' || type === 'interactive') {
    const button = type === 'button' ? obj(m.button) : obj(obj(m.interactive)?.button_reply);
    const payload = type === 'button' ? button?.payload : button?.id;
    const label = str(type === 'button' ? button?.text : button?.title, 64) ?? '';
    const parsed = parseButtonPayload(payload);
    if (parsed === null) return { ...base, kind: 'button', label };
    // M053: "Call me now" is a yes with `tap: true`; the database never sees `now` as a choice.
    if (parsed.choice === 'now') return { ...base, kind: 'button', choice: 'yes', tap: true, thread_hint: parsed.threadId, label };
    return { ...base, kind: 'button', choice: parsed.choice, thread_hint: parsed.threadId, label };
  }
  if (type === 'reaction') return { ...base, kind: 'reaction' };
  if (type !== null && MEDIA.has(type)) return { ...base, kind: 'media' };
  return base;
}

function parseStatus(s: Record<string, unknown> | null): StatusItem | null {
  if (s === null) return null;
  const id = str(s.id, 256);
  const status = s.status;
  if (id === null || (status !== 'sent' && status !== 'delivered' && status !== 'read' && status !== 'failed')) return null;
  const item: StatusItem = { id_sha: sha256Hex(id), status };
  if (status === 'failed') {
    const code = obj(arr(s.errors)[0])?.code;
    if (typeof code === 'number' && Number.isInteger(code)) {
      item.code = `meta_${code}`;
      if (RECIPIENT_FAILURE_CODES.has(code)) item.kind = 'recipient';
      else if (LATER_FAILURE_CODES.has(code)) item.kind = 'later';
    }
  }
  return item;
}
