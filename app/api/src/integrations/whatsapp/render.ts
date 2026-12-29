/**
 * whatsapp/render.ts: what each stored code says (M050). The database keeps codes only (W14); every
 * word comes from texts.ts (W21). Used by the sender (what goes to Meta) and by the candidate page's
 * panel (what the team reads).
 *
 * Buttons carry a payload `wa1:<choice>:<thread id>`, so a tap names its thread and its meaning
 * without any text. No number, name or message text is ever in a payload.
 *
 * M052: Lexy's reply codes (`lexy_*`, texts.ts `lexyReply`) render here too. `lexy_link` carries the
 * booking page URL, inserted by code from the public booking config (the model never writes a link);
 * without a usable URL it renders nothing and the sender fails the row `no_book_link`.
 */
import { isQuarterSlot, listSlots, slotDayLabel, slotInstant, slotTimeLabel } from './book-time.js';
import {
  BUTTON_BOOK_YES,
  BUTTON_CALL_ME_NOW,
  BUTTON_CANCEL_TIME,
  BUTTON_CHANGE_TIME,
  BUTTON_DONT_CALL_ME,
  BUTTON_OTHER_TIMES,
  BUTTON_SEE_TIMES,
  REPLY_BOOK_ASK,
  REPLY_BOOK_CANCELLED,
  REPLY_BOOK_HAVE,
  REPLY_BOOK_LIST,
  REPLY_BOOK_LIST_FAR,
  REPLY_BOOK_LIST_GONE,
  REPLY_BOOK_LIST_HOURS,
  REPLY_BOOK_LIST_NOT_FREE,
  REPLY_BOOK_MOVED,
  REPLY_BOOK_NONE,
  REPLY_BOOK_OK,
  REPLY_BOOK_TAKEN,
  bookText,
  BUTTON_NOT_INTERESTED,
  BUTTON_YES_CALL_ME,
  REPLY_CALL_CUT_OFF,
  REPLY_FALLBACK,
  REPLY_HANDOFF,
  REPLY_LATE_YES,
  REPLY_MEDIA,
  REPLY_NO_MORE_DEFERRALS,
  REPLY_NOT_INTERESTED,
  REPLY_STOP,
  REPLY_TAP_BOOKED,
  REPLY_TAP_CALLING,
  REPLY_TAP_CLOSED,
  REPLY_TAP_LAPSED,
  REPLY_TAP_MISSED,
  REPLY_TAP_OUT_OF_HOURS,
  REPLY_TAP_SOON,
  REPLY_TAP_TOMORROW,
  REPLY_TOMORROW,
  REPLY_YES_IN_HOURS,
  REPLY_YES_OUT_OF_HOURS,
  REPLY_YES_SOON,
  confirmationFor,
  LEXY_BOOK_PATH,
  LEXY_LINK_LINE_1,
  LEXY_LINK_LINE_2,
  lexyReply,
  renderTemplateBody,
  renderTemplateBodyFor,
  templateBodyForModel,
  withHandoff,
  type WhatsappButton,
  type WhatsappChoice,
  type WhatsappLane,
  type WhatsappTemplateKey,
} from './texts.js';
import { ledText } from './ai-answer.js';
import {
  NATURAL_ASK_CALL,
  NATURAL_ASK_NOW,
  NATURAL_FALLBACK,
  NATURAL_FALLBACK_COLD,
  NATURAL_TEXT_CODES,
  NATURAL_WHICH_ROLE,
  naturalVoiceOf,
  roleLines,
  type NaturalVoice,
} from './texts-natural.js';
import { HANDOFF_TAIL_HI, hinglishTextOf, NATURAL_WHICH_ROLE_HI } from './texts-natural-draft.js';
import {
  readTimesCode, timeButtonLabel, TIMES_SOFT, TIMES_SOFT_COLD, TIMES_SOFT_COLD_HINGLISH, TIMES_SOFT_HINGLISH, type TimesLanguage,
} from './texts-times.js';

/** M063: one row of a pick list (an interactive list message): the slot and the row's title. */
export interface ListRow {
  slot: string;
  title: string;
}

export type OutgoingReply =
  | { kind: 'text'; body: string }
  | { kind: 'buttons'; body: string; buttons: readonly WhatsappButton[] }
  /** M063: the pick list. Meta limits (spec 5.3): button <= 20, <= 10 rows in all, titles <= 24. */
  | { kind: 'list'; body: string; button: string; sections: readonly { title: string; rows: readonly ListRow[] }[] };

const CHOICES: readonly WhatsappChoice[] = ['yes', 'no', 'tomorrow', 'stop', 'later', 'keep', 'now', 'times', 'unbook'];
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

export function buttonPayload(choice: WhatsappChoice, threadId: string): string {
  return `wa1:${choice}:${threadId}`;
}

/** M063: a pick-list row (`pk`) or a "Yes, call then" (`at`) payload: `wa1:<kind><YYYYMMDDHHMI>:<thread>`. */
export function bookPayload(kind: 'pk' | 'at', slot: string, threadId: string): string {
  return `wa1:${kind}${slot}:${threadId}`;
}

/**
 * The choice and thread a payload names; null when it is not ours. M063: a booking payload also names
 * its slot (a real IST date and time on a quarter hour); `pick` / `at` exist only with a slot.
 */
export function parseButtonPayload(payload: unknown): { choice: WhatsappChoice; threadId: string; slot?: string } | null {
  if (typeof payload !== 'string' || payload.length > 100) return null;
  const b = /^wa1:(pk|at)([0-9]{12}):([0-9a-f-]{36})$/.exec(payload);
  if (b !== null) {
    if (!isQuarterSlot(b[2]) || !UUID.test(b[3]!)) return null;
    return { choice: b[1] === 'pk' ? 'pick' : 'at', threadId: b[3]!, slot: b[2]! };
  }
  const m = /^wa1:([a-z]{2,8}):([0-9a-f-]{36})$/.exec(payload);
  if (!m) return null;
  const choice = m[1] as WhatsappChoice;
  if (!CHOICES.includes(choice) || !UUID.test(m[2]!)) return null;
  return { choice, threadId: m[2]! };
}

/** M066: the application a "which one is this about?" button names; null when it is not such a payload. */
export function parseRolePayload(payload: unknown): { role: 'a' | 'b' | 'c'; threadId: string } | null {
  const m = typeof payload === 'string' && payload.length <= 100 ? /^wa1:role([abc]):([0-9a-f-]{36})$/.exec(payload) : null;
  return m !== null && UUID.test(m[2]!) ? { role: m[1] as 'a' | 'b' | 'c', threadId: m[2]! } : null;
}

const COLD_BUTTONS: readonly WhatsappButton[] = Object.freeze([
  Object.freeze({ label: BUTTON_YES_CALL_ME, choice: 'yes' as const }),
  Object.freeze({ label: BUTTON_NOT_INTERESTED, choice: 'no' as const }),
]);

/** M053: the one reply button of the tap follow-ups and the chat offer. */
const TAP_BUTTONS: readonly WhatsappButton[] = Object.freeze([
  Object.freeze({ label: BUTTON_CALL_ME_NOW, choice: 'now' as const }),
]);

/** M063: the booked reply's two buttons. */
const BOOKED_BUTTONS: readonly WhatsappButton[] = Object.freeze([
  Object.freeze({ label: BUTTON_CHANGE_TIME, choice: 'times' as const }),
  Object.freeze({ label: BUTTON_CANCEL_TIME, choice: 'unbook' as const }),
]);

export const BOOK_LIST_BODIES: Readonly<Record<string, string>> = Object.freeze({
  '': REPLY_BOOK_LIST,
  x: REPLY_BOOK_LIST_NOT_FREE,
  g: REPLY_BOOK_LIST_GONE,
  h: REPLY_BOOK_LIST_HOURS,
  f: REPLY_BOOK_LIST_FAR,
});

/** The pick list of a `bklist<r>_<d0>_<hex8>` code: one section per day, rows in time order. */
function bookList(reason: string, d0: string, hex8: string): OutgoingReply | null {
  const body = BOOK_LIST_BODIES[reason];
  const slots = listSlots(d0, hex8);
  if (body === undefined || slots === null) return null;
  const sections: { title: string; rows: ListRow[] }[] = [];
  for (const slot of slots) {
    const title = slotDayLabel(slot);
    const last = sections[sections.length - 1];
    if (last !== undefined && last.title === title) last.rows.push({ slot, title: slotTimeLabel(slot) });
    else sections.push({ title, rows: [{ slot, title: slotTimeLabel(slot) }] });
  }
  return { kind: 'list', body, button: BUTTON_SEE_TIMES, sections };
}

/** M063: the booking replies (codes `bk*`); null for an unknown code or a bad slot / list. */
function bookReply(code: string, language: TimesLanguage): OutgoingReply | null {
  if (code === 'bknone') return { kind: 'text', body: REPLY_BOOK_NONE };
  if (code === 'bkcancelled') {
    return {
      kind: 'buttons',
      body: REPLY_BOOK_CANCELLED,
      buttons: [{ label: BUTTON_OTHER_TIMES, choice: 'times' }, { label: BUTTON_DONT_CALL_ME, choice: 'stop' }],
    };
  }
  // M066 release B (0261): up to three free times as buttons; the tap books, like the button of "Shall I call you on ...?".
  if (code.startsWith('bkopt')) {
    const o = readTimesCode(code, language);
    if (o === null || o.slots.some((s) => !isQuarterSlot(s))) return null;
    return { kind: 'buttons', body: o.body, buttons: o.slots.map((slot): WhatsappButton => ({ label: timeButtonLabel(slot), choice: 'at', slot })) };
  }
  const l = /^bklist([xghf]?)_([0-9]{8})_([0-9a-f]{8})$/.exec(code);
  if (l !== null) return bookList(l[1]!, l[2]!, l[3]!);
  const m = /^(bkask|bkok|bkmoved|bkhave|bktaken)_([0-9]{12})$/.exec(code);
  if (m === null) return null;
  const kind = m[1]!;
  const slot = m[2]!;
  // bktaken names a slot someone else booked (any minute); every other code names a quarter slot.
  if (kind === 'bktaken' ? slotInstant(slot) === null : !isQuarterSlot(slot)) return null;
  switch (kind) {
    case 'bkask':
      return {
        kind: 'buttons',
        body: bookText(REPLY_BOOK_ASK, slot),
        buttons: [{ label: BUTTON_BOOK_YES, choice: 'at', slot }, { label: BUTTON_OTHER_TIMES, choice: 'times' }],
      };
    case 'bkok':
      return { kind: 'buttons', body: bookText(REPLY_BOOK_OK, slot), buttons: BOOKED_BUTTONS };
    case 'bkmoved':
      return { kind: 'buttons', body: bookText(REPLY_BOOK_MOVED, slot), buttons: BOOKED_BUTTONS };
    case 'bkhave':
      return { kind: 'buttons', body: bookText(REPLY_BOOK_HAVE, slot), buttons: BOOKED_BUTTONS };
    default:
      return { kind: 'text', body: bookText(REPLY_BOOK_TAKEN, slot) };
  }
}

/**
 * M066 release C: the same reply in Hinglish, for a row whose voice is `hi` (only while the owner's Hinglish switch is on).
 * The buttons, the day and the time stay as they are; a code without Hinglish words stays English.
 */
function inHinglish(code: string, r: OutgoingReply | null, handoffContact: string | null): OutgoingReply | null {
  if (r === null) return null;
  if (code === 'nat_role') return { ...r, body: roleTextIn('hi', r.body) };
  const text = hinglishTextOf(code);
  if (text === null) return r;
  const slot = /_([0-9]{12})$/.exec(code)?.[1];
  const body = slot === undefined ? text : bookText(text, slot);
  // W16's contact follows only the two fallback codes it follows in English.
  const contact = code === 'fallback' || code === 'fallback_buttons' ? withHandoff('', handoffContact) : '';
  // N105: the confirmed Hinglish line ends with the contact itself, no full stop.
  return { ...r, body: contact === '' ? body : `${body} ${contact.trim().replace(/^For anything else, write to/, HANDOFF_TAIL_HI).replace(/\.$/, '')}` };
}

/** The stored "which application" text with its first line in the row's language; the titles never change. */
function roleTextIn(voice: NaturalVoice | null, text: string): string {
  return voice === 'hi' && text.startsWith(NATURAL_WHICH_ROLE) ? `${NATURAL_WHICH_ROLE_HI}${text.slice(NATURAL_WHICH_ROLE.length)}` : text;
}

export interface RenderContext {
  /** The public booking page (`<first WEB_ORIGIN>/book`) while it is open; null otherwise. */
  bookUrl?: string | null;
  /**
   * M066: which words the stored code was sent with (0260 `voice`): 'en' = the natural-chat words (only the three "I did
   * not understand" codes differ), 'hi' = Hinglish (release C). Absent or null: the words of its day.
   */
  voice?: string | null;
  /** M066, the staff panel: the voice of each message by id (0260 `whatsapp_natural_voices`). */
  voices?: Readonly<Record<string, NaturalVoice>>;
}

/** M066: the natural-chat replies: the `nat_*` codes, and the old fallback codes sent with the new words. */
function naturalReply(code: string, voice: NaturalVoice | null, handoffContact: string | null, chatText: string | null): OutgoingReply | null | undefined {
  if (voice !== null) {
    if (code === 'fallback') return { kind: 'text', body: withHandoff(NATURAL_FALLBACK, handoffContact) };
    if (code === 'fallback_buttons') return { kind: 'buttons', body: withHandoff(NATURAL_FALLBACK_COLD, handoffContact), buttons: COLD_BUTTONS };
    if (code === 'lexy_fallback') return { kind: 'text', body: NATURAL_FALLBACK };
  }
  if (!code.startsWith('nat_')) return undefined;
  const text = Object.hasOwn(NATURAL_TEXT_CODES, code) ? NATURAL_TEXT_CODES[code] : undefined;
  if (text !== undefined) return { kind: 'text', body: text };
  if (code === 'nat_fb_b') return { kind: 'buttons', body: NATURAL_FALLBACK_COLD, buttons: COLD_BUTTONS };
  if (code === 'nat_call') return { kind: 'buttons', body: NATURAL_ASK_CALL, buttons: COLD_BUTTONS };
  if (code === 'nat_soft') {
    return { kind: 'buttons', body: voice === 'hi' ? TIMES_SOFT_HINGLISH : TIMES_SOFT, buttons: [{ label: BUTTON_OTHER_TIMES, choice: 'times' }, { label: BUTTON_NOT_INTERESTED, choice: 'no' }] };
  }
  if (code === 'nat_soft_cold') return { kind: 'buttons', body: voice === 'hi' ? TIMES_SOFT_COLD_HINGLISH : TIMES_SOFT_COLD, buttons: COLD_BUTTONS };
  if (code === 'nat_now') return { kind: 'buttons', body: NATURAL_ASK_NOW, buttons: TAP_BUTTONS };
  if (code === 'nat_role') {
    // The finished text (question and numbered titles) is stored like a chat reply; one button per title.
    const body = typeof chatText === 'string' ? chatText.trim() : '';
    if (body === '') return null;
    const buttons = roleLines(body).map((l): WhatsappButton => ({
      label: l.line.slice(0, 20).trim(),
      choice: l.slot === 1 ? 'rolea' : l.slot === 2 ? 'roleb' : 'rolec',
    }));
    return buttons.length === 0 ? { kind: 'text', body } : { kind: 'buttons', body, buttons };
  }
  return null;
}

/**
 * A fixed reply by its code. `chat` is the model's checked words (text from the claim). Null for an
 * unknown code: the sender then fails the row (`unknown_code`) rather than send anything else.
 * N70: with any other code `chatText` is a line that goes in front of the fixed text.
 */
export function renderReply(
  code: string | null,
  handoffContact: string | null,
  chatText?: string | null,
  ctx: RenderContext = {},
): OutgoingReply | null {
  const r = renderEnglish(code, handoffContact, chatText, ctx);
  const own = typeof code === 'string' && naturalVoiceOf(ctx.voice) === 'hi' ? inHinglish(code, r, handoffContact) : r;
  return typeof code === 'string' && !WORDS_CODES.has(code) ? led(own, chatText) : own;
}

/** The codes whose stored words are the message itself. */
const WORDS_CODES: ReadonlySet<string> = new Set(['chat', 'chat_tap', 'staff', 'nat_role']);

/** N70: a fixed text whose row carries words: the approved AI line, in front of the text. The buttons stay. */
function led(r: OutgoingReply | null, line: string | null | undefined): OutgoingReply | null {
  return r === null || typeof line !== 'string' || line.trim() === '' ? r : { ...r, body: ledText(line.trim(), r.body) ?? r.body };
}

function renderEnglish(
  code: string | null,
  handoffContact: string | null,
  chatText: string | null | undefined,
  ctx: RenderContext,
): OutgoingReply | null {
  if (typeof code === 'string') {
    const natural = naturalReply(code, naturalVoiceOf(ctx.voice), handoffContact, chatText ?? null);
    if (natural !== undefined) return natural;
  }
  if (typeof code === 'string' && code.startsWith('lexy_')) {
    return lexyReply(code, { bookUrl: ctx.bookUrl ?? null });
  }
  // M063: booking codes (`bk*`) never collide with today's codes.
  if (typeof code === 'string' && code.startsWith('bk')) return bookReply(code, naturalVoiceOf(ctx.voice) === 'hi' ? 'hinglish' : 'en');
  switch (code) {
    case 'stop':
      return { kind: 'text', body: REPLY_STOP };
    case 'late_yes':
      return { kind: 'text', body: REPLY_LATE_YES };
    case 'yes_in_hours':
      return { kind: 'text', body: REPLY_YES_IN_HOURS };
    case 'yes_out_of_hours':
      return { kind: 'text', body: REPLY_YES_OUT_OF_HOURS };
    case 'yes_soon':
      return { kind: 'text', body: REPLY_YES_SOON };
    case 'not_interested':
      return { kind: 'text', body: REPLY_NOT_INTERESTED };
    case 'tomorrow':
      return { kind: 'text', body: REPLY_TOMORROW };
    case 'no_more_deferrals':
      return { kind: 'text', body: REPLY_NO_MORE_DEFERRALS };
    case 'media':
      return { kind: 'text', body: REPLY_MEDIA };
    case 'fallback':
      return { kind: 'text', body: withHandoff(REPLY_FALLBACK, handoffContact) };
    case 'fallback_buttons':
      // W10: on an open cold question the buttons come again, so a typed answer is never lost.
      return { kind: 'buttons', body: withHandoff(REPLY_FALLBACK, handoffContact), buttons: COLD_BUTTONS };
    case 'handoff':
      return { kind: 'text', body: withHandoff(REPLY_HANDOFF, handoffContact) };
    case 'confirm_stop':
    case 'confirm_yes':
    case 'confirm_no':
    case 'confirm_tomorrow': {
      const c = confirmationFor(code.slice('confirm_'.length) as 'stop' | 'yes' | 'no' | 'tomorrow');
      return { kind: 'buttons', body: c.body, buttons: c.buttons };
    }
    case 'chat':
    // M054: a TA's reply from HIKU: the stored words (signature included), plain text like a chat reply.
    case 'staff':
      return typeof chatText === 'string' && chatText.trim() !== '' ? { kind: 'text', body: chatText } : null;
    // ── M053 "Call me now": fixed tap replies (text), follow-ups and the chat offer (one button).
    case 'tap_calling':
      return { kind: 'text', body: REPLY_TAP_CALLING };
    case 'tap_soon':
      return { kind: 'text', body: REPLY_TAP_SOON };
    case 'tap_out_of_hours':
      return { kind: 'text', body: REPLY_TAP_OUT_OF_HOURS };
    case 'tap_tomorrow':
      return { kind: 'text', body: REPLY_TAP_TOMORROW };
    case 'tap_booked':
      return { kind: 'text', body: REPLY_TAP_BOOKED };
    case 'tap_closed':
      return { kind: 'text', body: REPLY_TAP_CLOSED };
    case 'tap_missed':
      return { kind: 'buttons', body: REPLY_TAP_MISSED, buttons: TAP_BUTTONS };
    case 'call_cut_off':
      return { kind: 'buttons', body: REPLY_CALL_CUT_OFF, buttons: TAP_BUTTONS };
    case 'tap_lapsed':
      return { kind: 'buttons', body: REPLY_TAP_LAPSED, buttons: TAP_BUTTONS };
    case 'chat_tap':
      // The words travel like `chat` (the offer text in the candidate's language); the button is code's.
      return typeof chatText === 'string' && chatText.trim() !== '' ? { kind: 'buttons', body: chatText, buttons: TAP_BUTTONS } : null;
    default:
      return null;
  }
}

const TEMPLATE_KEYS: readonly string[] = ['warm', 'cold', 'lexy_invite', 'lexy_reminder', 'warm_tap'];

/** A stored template code as a template key (`lexy` alone, the lane, means the invite). */
export function templateKeyOf(code: string | null): WhatsappTemplateKey | null {
  if (code === 'lexy') return 'lexy_invite';
  return code !== null && TEMPLATE_KEYS.includes(code) ? (code as WhatsappTemplateKey) : null;
}

/** What the team reads on the panel for one of our messages. */
export function panelText(
  kind: string,
  code: string | null,
  text: string | null,
  firstName: string | null,
  jobTitle: string | null,
  handoffContact: string | null,
  ctx: RenderContext = {},
): string {
  const key = kind === 'template' ? templateKeyOf(code) : null;
  if (key === 'warm' || key === 'cold') return renderTemplateBody(key as WhatsappLane, firstName ?? '', jobTitle ?? '');
  if (key !== null) return renderTemplateBodyFor(key, firstName ?? '', jobTitle ?? '');
  if (code === 'chat' || code === 'chat_tap' || code === 'staff') return text ?? '';
  if (code === 'nat_role') return roleTextIn(naturalVoiceOf(ctx.voice), text ?? '');
  const r = renderReply(code, handoffContact, text, ctx);
  // The team still sees what the link message said while the booking page is closed.
  if (r === null && code === 'lexy_link') return `${LEXY_LINK_LINE_1} ${LEXY_BOOK_PATH}\n${LEXY_LINK_LINE_2}`;
  // M063: the team reads the times a pick list offered.
  if (r !== null && r.kind === 'list') {
    const rows = r.sections.flatMap((sec) => sec.rows.map((row) => `${sec.title} ${row.title}`));
    return `${r.body} Times offered: ${rows.join(', ')}`;
  }
  return r === null ? '' : r.body;
}

/** The first message as the model may see it: no name (W18). */
export function modelTemplateText(lane: WhatsappLane, jobTitle: string | null): string {
  return templateBodyForModel(lane, jobTitle ?? '');
}

export type PanelLane = 'warm' | 'cold' | 'lexy';
export type PanelFrom = 'christy' | 'lexy' | 'candidate' | 'staff';

export interface PanelMessage {
  id: string;
  at: string;
  from: PanelFrom;
  kind: 'template' | 'text' | 'button' | 'media';
  text: string;
  status: string | null;
  /** M054, from 'staff' only: the sending TA's first name, or null. */
  by?: string | null;
  /** M054, from 'staff' only: why it was not delivered (a code), or null. */
  failure_code?: string | null;
}

export interface PanelThread {
  id: string;
  job_title: string;
  lane: PanelLane;
  state: string;
  needs_team: boolean;
  messages: PanelMessage[];
}

const FROMS: readonly string[] = ['christy', 'lexy', 'candidate', 'staff'];
const STAFF_BY = /^[A-Z][A-Za-z'-]{0,29}$/;
const STAFF_FAILURE = /^[a-z0-9_]{1,48}$/;

/**
 * Messages of one thread as the team reads them: our codes rendered from texts.ts, the chat words and
 * the candidate's words as stored. Unknown shapes are dropped. A message from 'christy' on a Lexy
 * thread (the 0216 view names every message of ours 'christy') is shown as Lexy's.
 */
export function panelMessages(
  raw: unknown,
  lane: PanelLane,
  firstName: string | null,
  jobTitle: string,
  handoffContact: string | null,
  ctx: RenderContext = {},
): PanelMessage[] {
  const out: PanelMessage[] = [];
  for (const m of Array.isArray(raw) ? raw : []) {
    if (m === null || typeof m !== 'object') continue;
    const r = m as Record<string, unknown>;
    if (typeof r.id !== 'string' || typeof r.at !== 'string' || typeof r.from !== 'string' || !FROMS.includes(r.from)) continue;
    const kind = typeof r.kind === 'string' ? r.kind : 'text';
    const code = typeof r.code === 'string' ? r.code : null;
    const text = typeof r.text === 'string' ? r.text : null;
    const ours = r.from !== 'candidate';
    const voice = ctx.voices !== undefined && Object.hasOwn(ctx.voices, r.id) ? ctx.voices[r.id] : undefined;
    const shown = ours
      ? panelText(kind, code, text, firstName, jobTitle, handoffContact, voice === undefined ? ctx : { ...ctx, voice })
      : (text ?? '');
    const from: PanelFrom = r.from === 'christy' && lane === 'lexy' ? 'lexy' : (r.from as PanelFrom);
    out.push({
      id: r.id,
      at: r.at,
      from,
      kind: kind === 'template' || kind === 'button' || kind === 'media' ? kind : 'text',
      text: shown,
      status: typeof r.status === 'string' ? r.status : null,
      // M054: only a staff message carries who sent it and why it failed (shape-checked; nothing else passes).
      ...(from === 'staff' ? {
        by: typeof r.by === 'string' && STAFF_BY.test(r.by) ? r.by : null,
        failure_code: typeof r.failure_code === 'string' && STAFF_FAILURE.test(r.failure_code) ? r.failure_code : null,
      } : {}),
    });
  }
  return out;
}

/** M066: the ids of our messages in a view's message list, at most 1,000 (for `naturalVoices`). */
export function messageIdsOf(raw: unknown): string[] {
  return (Array.isArray(raw) ? raw : [])
    .flatMap((m) => {
      const r = m !== null && typeof m === 'object' ? (m as Record<string, unknown>) : {};
      return typeof r.id === 'string' && UUID.test(r.id) && typeof r.code === 'string' ? [r.id] : [];
    })
    .slice(-1000);
}

/** The panel body (W15; M052 every lane) from whatsapp_candidate_view(_v2): codes rendered, unknown shapes dropped. */
export function whatsappPanelThreads(view: Record<string, unknown>, handoffContact: string | null, ctx: RenderContext = {}): PanelThread[] {
  const firstName = typeof view.first_name === 'string' ? view.first_name : null;
  const threads = Array.isArray(view.threads) ? view.threads : [];
  const out: PanelThread[] = [];
  for (const raw of threads) {
    if (raw === null || typeof raw !== 'object') continue;
    const t = raw as Record<string, unknown>;
    if (typeof t.id !== 'string' || (t.lane !== 'warm' && t.lane !== 'cold' && t.lane !== 'lexy')) continue;
    const lane = t.lane as PanelLane;
    const jobTitle = typeof t.job_title === 'string' ? t.job_title : '';
    out.push({
      id: t.id,
      job_title: jobTitle,
      lane,
      state: typeof t.state === 'string' ? t.state : 'unknown',
      needs_team: t.needs_team === true,
      messages: panelMessages(t.messages, lane, firstName, jobTitle, handoffContact, ctx),
    });
  }
  return out;
}

/**
 * The candidate page's Lexy invite button from whatsapp_candidate_view_v2; null when absent. M052:
 * `job_title` is the invited application's job (flattened, at most 200 characters), null when the
 * view does not carry it.
 */
export function whatsappPanelLexy(view: Record<string, unknown>): { can_invite: boolean; code: string | null; application_link_id: string | null; job_title: string | null } | null {
  const l = view.lexy;
  if (l === null || typeof l !== 'object') return null;
  const r = l as Record<string, unknown>;
  const code = typeof r.code === 'string' && /^[a-z0-9_]{1,48}$/.test(r.code) ? r.code : null;
  const link = typeof r.application_link_id === 'string' && UUID.test(r.application_link_id) ? r.application_link_id : null;
  const title = typeof r.job_title === 'string' ? r.job_title.replace(/[\u0000-\u001f\u007f]/g, ' ').replace(/\s+/g, ' ').trim().slice(0, 200) : '';
  return { can_invite: r.can_invite === true && link !== null, code, application_link_id: link, job_title: title === '' ? null : title };
}
