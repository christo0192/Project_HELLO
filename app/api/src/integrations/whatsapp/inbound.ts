/**
 * whatsapp/inbound.ts: turn a verified Meta webhook body into what the database takes (M050).
 *
 * Every Meta id and every number is hashed here (sha256 hex): the number as `+<digits>`, the same way
 * the database hashes candidates.phone_e164, so a reply finds its thread without the number ever being
 * stored. Typed words are classified by the code lists (classify.ts, W10); a button is read from our
 * own payload (`wa1:<choice>:<thread>`). Only typed words and a button's label travel on, and only
 * into whatsapp_chat_messages (W14).
 *
 * M063 "book a call time": a pick-list tap (`interactive.list_reply`) is read like a reply button. Only
 * when the caller passes `book` (the env arm WHATSAPP_BOOK_ENABLED is on): a typed `other` / `yes` text
 * that the strict reader (book-time.ts) reads as a time gets `book`, and every item gets `book_xpp` when
 * the dialler holds phone-parsing links. Without `book` every item is today's, byte for byte.
 *
 * M066 "Natural chat": only when the caller passes `natural` (the env arm WHATSAPP_NATURAL_ENABLED is on) does
 * every item get `nat`: what a short typed answer says (natural-read.ts), what kind of unreadable message came,
 * which application a role button names, a thumbs-up reaction and the message it is on. Without it every item is
 * today's, byte for byte. Release B: a wish about when to call (natural-time.ts, `when`) and a message that only puts
 * the decision off (`soft`) travel on `nat` too; the database acts on them only while its everyday times are on.
 *
 * Pure: no I/O, never throws.
 */
import { readCallTime } from './book-time.js';
import { asksForCall, asksForCallNow, classifyInbound } from './classify.js';
import { asksForCallShort, isSoftNo, isThumbsUp, readNatural } from './natural-read.js';
import { callOtherDay, noCallUntil, readTimeWish } from './natural-time.js';
import { namesJob, readLeave, readUndo } from './natural-undo.js';
import { parseButtonPayload, parseRolePayload } from './render.js';
import { sha256Hex } from './sender.js';
import type { InboundItem, InboundNatural, StatusItem } from './store.js';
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
  /** M066 (armed only): the messages' raw ids by their hash, for the ticks. Memory only, never stored or logged. */
  rawIds?: Map<string, string>;
}

/** M063: what the booking side of the webhook needs; null / absent = booking not armed (today's items). */
export interface WebhookBookOptions {
  /** The route's clock, the same instant later passed to SQL as `p_now`. */
  nowIso: string;
  /** The dialler holds phone-parsing links (whatsappPlanScope().excludePhoneParsing). */
  excludePhoneParsing: boolean;
}

export function parseWebhook(body: unknown, ownPhoneNumberId: string | null, book?: WebhookBookOptions | null, natural = false): ParsedWebhook {
  const out: ParsedWebhook = { messages: [], statuses: [], foreign: 0, ...(natural ? { rawIds: new Map<string, string>() } : {}) };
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
        const m = obj(raw);
        const item = parseMessage(m);
        if (item === null) continue;
        const booked = book ? withBook(item, book) : item;
        if (!natural) {
          out.messages.push(booked);
          continue;
        }
        out.messages.push(withNatural(booked, m!, book?.nowIso ?? null));
        if (item.kind !== 'reaction') out.rawIds!.set(item.mid_sha, m!.id as string);
      }
      for (const raw of arr(value.statuses)) {
        const item = parseStatus(obj(raw));
        if (item !== null) out.statuses.push(item);
      }
    }
  }
  return out;
}

/** M063: the booking fields of an item (only while booking is armed). */
function withBook(item: InboundItem, book: WebhookBookOptions): InboundItem {
  let out = item;
  if (item.kind === 'text' && (item.class === 'other' || item.class === 'yes') && item.tap !== true && typeof item.text === 'string') {
    const read = readCallTime(item.text, book.nowIso);
    if (read.kind === 'at') out = { ...out, book: { kind: 'at', slot: read.slot } };
    else if (read.kind === 'refused') out = { ...out, book: { kind: 'refused', why: read.why } };
  }
  return book.excludePhoneParsing ? { ...out, book_xpp: true } : out;
}

const FILES = new Set(['image', 'video', 'document']);
/** Not something the candidate said: no reply of ours fits. */
const NOT_A_MESSAGE = new Set(['system', 'request_welcome']);

/** M066: `nat` on an item, read from Meta's message (only while natural chat is armed). */
function withNatural(item: InboundItem, m: Record<string, unknown>, nowIso: string | null): InboundItem {
  const nat: InboundNatural = { v: 1 };
  const type = str(m.type, 32);
  if (item.kind === 'text') {
    Object.assign(nat, readNatural(item.text ?? ''));
    // A cancel, a withdrawal, the job they name (0271). "Cancel the call at 5" is no wish for five o'clock.
    const undo = item.class === 'stop' ? null : readUndo(item.text ?? '', nowIso ?? item.at);
    const leave = item.class === 'stop' ? null : readLeave(item.text ?? '');
    if (leave !== null) nat.leave = leave;
    if (undo !== null || leave !== null) {
      if (undo !== null) nat.undo = undo;
      const taken: InboundItem = { ...item, nat };
      delete taken.book;
      return taken;
    }
    const about = namesJob(item.text ?? '');
    if (about !== undefined) nat.about = about;
    // Release B: only what no other reader took. The database ignores both while everyday times are off.
    if (nat.ans === undefined && item.tap !== true && item.book === undefined) {
      if (nowIso !== null && (item.class === 'other' || item.class === 'stop_maybe')) {
        let when = readTimeWish(item.text ?? '', nowIso);
        // "Don't call me for the next 3 days" has a STOP phrase in it. The database takes a time beside one only as "not
        // before <time>", and there a day's start (09:00) is not one: so from a quarter past nine
        // "Call mat karna aaj, kal subah karna" the same, and only up to the evening's end: from their time to 21:00
        const until = item.class === 'stop_maybe' ? noCallUntil(item.text ?? '', nowIso) ?? callOtherDay(item.text ?? '', nowIso) : null;
        if (until !== null) {
          const from = until.k === 'at' ? until.slot : until.from;
          when = { k: 'win', from: from.replace(/0900$/, '0915'), to: `${from.slice(0, 8)}2100` };
        }
        if (when.k !== 'none') nat.when = when;
      }
      if (nat.when === undefined && item.class === 'other' && isSoftNo(item.text ?? '')) nat.soft = true;
    }
    if (asksForCallShort(item.text ?? '')) return { ...item, call_ask: true, nat };
  } else if (item.kind === 'button') {
    if (item.choice === undefined) {
      const interactive = obj(m.interactive);
      const role = parseRolePayload(obj(interactive?.button_reply)?.id);
      if (role !== null) return { ...item, thread_hint: role.threadId, nat: { ...nat, role: role.role, pick: true } };
    }
  } else if (item.kind === 'reaction') {
    const r = obj(m.reaction);
    const on = str(r?.message_id, 256);
    if (on !== null && isThumbsUp(r?.emoji)) {
      nat.ans = 'thumb';
      nat.on_sha = sha256Hex(on);
    }
  } else if (item.kind === 'media') {
    nat.mtype = type === 'audio' || type === 'voice' ? 'voice' : type !== null && FILES.has(type) ? 'file' : 'other';
  } else if (type === null || !NOT_A_MESSAGE.has(type)) {
    nat.mtype = 'other';
  }
  return { ...item, nat };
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
    // M063: a pick-list tap (list_reply) carries our payload in `id` and the row title, as a reply button.
    const interactive = obj(m.interactive);
    const button = type === 'button' ? obj(m.button) : (obj(interactive?.button_reply) ?? obj(interactive?.list_reply));
    const payload = type === 'button' ? button?.payload : button?.id;
    const label = str(type === 'button' ? button?.text : button?.title, 64) ?? '';
    const parsed = parseButtonPayload(payload);
    if (parsed === null) return { ...base, kind: 'button', label };
    // M053: "Call me now" is a yes with `tap: true`; the database never sees `now` as a choice.
    if (parsed.choice === 'now') return { ...base, kind: 'button', choice: 'yes', tap: true, thread_hint: parsed.threadId, label };
    // M063: a booking row or "Yes, call then" names its slot; SQL decides what it does (never a Yes when off).
    if (parsed.slot !== undefined) return { ...base, kind: 'button', choice: parsed.choice, book_slot: parsed.slot, thread_hint: parsed.threadId, label };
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
