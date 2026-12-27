/**
 * M054: TAs reply to a candidate's WhatsApp chat from HIKU. Plain-words lines for the reply box, the
 * bot-quiet notice, a TA's message that was not delivered, and the two Overview switch rows added with
 * it ("Replies from the team" and M053's "Call me now button"). Pure functions: the API's codes in,
 * sentences out; a code this file does not know gets a general sentence, never the code itself.
 *
 * The rules themselves are the API's and the database's (routes/whatsapp-staff-reply.ts, migration
 * 0231): this file only counts characters the way they do, to show the counter.
 */
import type { SwitchCopy } from './whatsapp';
import type { WhatsappStaffReplyBlock, WhatsappStaffReplyRefusal } from './whatsapp-staff-reply-types';

/** The longest reply, in characters after trimming (0231 `whatsapp_staff_reply_max_chars`). */
export const STAFF_REPLY_MAX = 1000;

/** Characters as the API and SQL `length()` count them: code points of the trimmed text. */
export function replyLength(text: string): number {
  return [...text.trim()].length;
}

/** "{n} / 1,000" under the box. */
export function replyCounter(text: string): { line: string; over: boolean; count: number } {
  const count = replyLength(text);
  return { line: `${count.toLocaleString('en-IN')} / ${STAFF_REPLY_MAX.toLocaleString('en-IN')}`, over: count > STAFF_REPLY_MAX, count };
}

export type ReplyBot = 'christy' | 'lexy';

export function botName(bot: ReplyBot): string {
  return bot === 'lexy' ? 'Lexy' : 'Christy';
}

/**
 * Why the box is closed (design section 1), in the TA's words. `lastInboundLabel` is the candidate's
 * last message time already formatted, or null when they never wrote.
 */
export function replyBlockLine(code: WhatsappStaffReplyBlock | null, bot: ReplyBot, lastInboundLabel: string | null): string {
  switch (code) {
    case 'off':
      return 'Replying from HIKU is switched off. An admin can switch it on in Overview.';
    case 'not_connected':
      return "WhatsApp is not connected yet, so replies can't be sent.";
    case 'paused':
      return 'WhatsApp messages are paused. Nothing can be sent until an admin resumes them.';
    case 'dsar_hold':
      return "This candidate's data is held for a data request, so we can't message them.";
    case 'opted_out':
      return 'This candidate asked us not to message them (STOP). Replies are blocked.';
    case 'number_changed':
      return "The candidate's number has changed since this chat, so replies are blocked.";
    case 'window_closed':
      return lastInboundLabel
        ? `You can reply only within 24 hours of the candidate's last message. Their last message was on ${lastInboundLabel}, so WhatsApp won't deliver a typed reply now.`
        : "The candidate hasn't written to us, so WhatsApp only allows approved templates.";
    case 'bot_replying':
      return `${botName(bot)} is answering this chat right now. Try again in a minute.`;
    default:
      return "Replies can't be sent on this chat right now.";
  }
}

const STALE_VIEW_LINE = 'New messages arrived. The chat was reloaded: read them, then send again.';

/**
 * A refused send (`{error: 'refused', code}`): what the TA reads under the box. The text stays in the
 * box for every one of these. `count` is the reply's length now, for `too_long`.
 */
export function replyRefusalLine(code: WhatsappStaffReplyRefusal | string | null, bot: ReplyBot, count: number, lastInboundLabel: string | null): string | null {
  switch (code) {
    case 'link_not_allowed':
      return 'Remove the link. Only the interview booking link can be sent here. Words joined by a full stop, like "time.In" or "ASP.NET", count as a link too: add a space or write them another way.';
    case 'contact_in_text':
      return "Remove the phone number or email address. Replies can't share contact details. Ten digits close together, like 1200000-1500000, count as a phone number too: write 12-15 lakh.";
    case 'too_long':
      return `Keep it under 1,000 characters (now ${count.toLocaleString('en-IN')}).`;
    case 'empty':
      return 'Type a message first.';
    case 'bad_characters':
      return 'Remove the special control characters.';
    case 'rate_limited_you':
      return "You're sending a lot. Wait a few minutes.";
    case 'rate_limited_thread':
      return 'This chat has had many replies. Wait a few minutes.';
    case 'stale_view':
      return STALE_VIEW_LINE;
    case 'off':
    case 'not_connected':
    case 'paused':
    case 'dsar_hold':
    case 'opted_out':
    case 'number_changed':
    case 'window_closed':
    case 'bot_replying':
      return replyBlockLine(code, bot, lastInboundLabel);
    default:
      return null;
  }
}

/** True for the refusal that means "the panel was out of date": the chat is read again. */
export function isStaleView(code: string | null | undefined): boolean {
  return code === 'stale_view';
}

/** Why a TA's message was not delivered (its `failure_code`), design section 5. */
export function staffFailureLabel(code: string | null | undefined): string {
  switch (code) {
    case 'window_closed':
    case 'meta_131047':
      return 'The 24-hour window had closed.';
    case 'opted_out':
      return 'The candidate opted out.';
    case 'number_changed':
      return "The candidate's number changed.";
    case 'expired':
      return 'Not sent within 24 hours.';
    case 'meta_131026':
    case 'meta_131050':
    case 'meta_131021':
      return 'WhatsApp could not deliver to this number.';
    case 'meta_unavailable':
      return 'WhatsApp was unavailable. Send it again.';
    case 'unknown_code':
      return 'HIKU could not send it (needs an engineer).';
    case null:
    case undefined:
    case '':
      return 'WhatsApp did not accept it.';
    default:
      return /^[a-z0-9_]{1,48}$/.test(code) ? `WhatsApp did not accept it (${code}).` : 'WhatsApp did not accept it.';
  }
}

const FIRST_NAME = /^[A-Za-z][A-Za-z'-]{0,29}$/;

/** Who sent a TA's message, as staff read it: "Sent by Priya (team)", or "Sent by the team". */
export function staffSenderLabel(by: string | null | undefined): string {
  return typeof by === 'string' && FIRST_NAME.test(by) ? `Sent by ${by} (team)` : 'Sent by the team';
}

/**
 * The newest message time the panel shows, sent back exactly as the API gave it (F6, `seen_until`).
 * With no message at all, the start of time: any message on the thread then answers stale_view.
 */
export function newestSeen(messages: readonly { at: string }[]): string {
  let best: string | null = null;
  let bestMs = Number.NEGATIVE_INFINITY;
  for (const m of messages) {
    const ms = Date.parse(m.at);
    if (Number.isNaN(ms)) continue;
    if (best === null || ms > bestMs || (ms === bestMs && m.at > best)) {
      best = m.at;
      bestMs = ms;
    }
  }
  return best ?? '1970-01-01T00:00:00Z';
}

/**
 * The Overview switches added after M052, in the words of the other switch rows (lib/whatsapp.ts
 * SWITCH_COPY): M054's two, M063's "Book a call time" and M066's "Natural chat".
 */
export type ExtraSwitchName = 'staff_reply' | 'tap' | 'book' | 'natural' | 'natural_times' | 'natural_hinglish';

export const EXTRA_SWITCH_COPY: Readonly<Record<ExtraSwitchName, SwitchCopy>> = Object.freeze({
  staff_reply: {
    title: 'Replies from the team',
    bot: 'both',
    on: "TAs and admins can reply to candidates' WhatsApp chats from the Chats tab, within 24 hours of the candidate's last message. The bot stays quiet on a chat for 24 hours after a teammate replies.",
    off: 'Nobody can reply from HIKU any more. Chats the bot was keeping quiet on go back to the bot at once.',
    whileOff: 'Nobody can reply to WhatsApp chats from HIKU.',
  },
  tap: {
    title: 'Call me now button',
    bot: 'christy',
    on: "Christy's WhatsApp messages carry a Call me now button. A tap makes Christy call within a couple of minutes.",
    off: "Christy's messages go without the Call me now button. A button already sent still works as a Yes.",
    whileOff: "Christy's messages have no Call me now button.",
  },
  book: {
    title: 'Book a call time',
    bot: 'christy',
    on: "Candidates can pick a time for Christy's call on WhatsApp, today or the next 3 days, between 9 AM and 9 PM. Christy asks them to confirm before she books it.",
    off: 'Candidates can no longer book a call time on WhatsApp. Calls already booked still go ahead.',
    whileOff: 'Candidates cannot book a call time on WhatsApp.',
  },
  natural: {
    title: 'Natural chat',
    bot: 'both',
    on: 'Christy and Lexy understand a typed yes or no, answer several quick messages together, and show blue ticks and typing. Christy still calls or books only after a clear yes.',
    off: 'Both bots go back to the way they chatted before. Calls already booked still go ahead.',
    whileOff: 'A typed yes to a question may get no answer. Buttons work as always.',
  },
  natural_times: {
    title: 'Everyday times',
    bot: 'christy',
    on: 'Christy understands "after 6" or "tomorrow evening": she offers up to three free times to tap, and does not call before the time the candidate named that day. "Will let you know" gets a friendly line.',
    off: 'Christy reads only exact times again, for example "tomorrow 5 pm". A call that is waiting for the time a candidate named still waits.',
    whileOff: 'Only an exact time is understood. "Not before 6" does not hold back a call.',
  },
  natural_hinglish: {
    title: 'Hinglish replies',
    bot: 'both',
    on: 'Candidates who write in Hindi or Hinglish get the fixed replies in Hinglish. Buttons stay in English. This works only while Natural chat is on.',
    off: 'Every candidate gets the fixed replies in English again.',
    whileOff: 'The fixed replies are in English for everyone.',
  },
});

export const TAP_NOT_ARMED_LINE = "This can't be switched on yet: the server setting for Call me now is off.";
/** M063: under the "Book a call time" row while the server setting (env arm) is off. */
export const BOOK_NOT_ARMED_HINT = "The server setting for booking a call time is off, so this switch can't be turned on yet.";
/** M063: the "Book a call time" switch refused with 409 `not_armed`. */
export const BOOK_NOT_ARMED_LINE = "This can't be switched on yet: the server setting for booking a call time is off.";
/** M066: under the "Natural chat" row while the server setting (env arm) is off. */
export const NATURAL_NOT_ARMED_HINT = "The server setting for natural chat is off, so this switch can't be turned on yet.";
/** M066: the "Natural chat" switch refused with 409 `not_armed`. */
export const NATURAL_NOT_ARMED_LINE = "This can't be switched on yet: the server setting for natural chat is off.";
/** M066: under a part of natural chat while "Natural chat" itself is off. */
export const NATURAL_PART_HINT = 'Works only while Natural chat is on.';
export const TAP_TEMPLATE_HINT = "The new WhatsApp message isn't set up yet, so warm candidates still get today's message.";

export function tapWaitLine(minutes: number): string {
  return `If the candidate doesn't tap, Christy calls after ${minutes} minutes.`;
}

/** A fresh compose key. `crypto.randomUUID` where there is one, else a v4 UUID from random bytes. */
export function newClientKey(): string {
  const c = globalThis.crypto;
  if (c && typeof c.randomUUID === 'function') return c.randomUUID();
  const b = new Uint8Array(16);
  if (c && typeof c.getRandomValues === 'function') c.getRandomValues(b);
  else for (let i = 0; i < 16; i += 1) b[i] = Math.floor(Math.random() * 256);
  b[6] = (b[6] & 0x0f) | 0x40;
  b[8] = (b[8] & 0x3f) | 0x80;
  const h = [...b].map((x) => x.toString(16).padStart(2, '0')).join('');
  return `${h.slice(0, 8)}-${h.slice(8, 12)}-${h.slice(12, 16)}-${h.slice(16, 20)}-${h.slice(20)}`;
}
