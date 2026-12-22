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
import {
  BUTTON_CALL_ME_NOW,
  BUTTON_NOT_INTERESTED,
  BUTTON_YES_CALL_ME,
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

export type OutgoingReply =
  | { kind: 'text'; body: string }
  | { kind: 'buttons'; body: string; buttons: readonly WhatsappButton[] };

const CHOICES: readonly WhatsappChoice[] = ['yes', 'no', 'tomorrow', 'stop', 'later', 'keep', 'now'];
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

export function buttonPayload(choice: WhatsappChoice, threadId: string): string {
  return `wa1:${choice}:${threadId}`;
}

/** The choice and thread a payload names; null when it is not ours. */
export function parseButtonPayload(payload: unknown): { choice: WhatsappChoice; threadId: string } | null {
  if (typeof payload !== 'string' || payload.length > 100) return null;
  const m = /^wa1:([a-z]{2,8}):([0-9a-f-]{36})$/.exec(payload);
  if (!m) return null;
  const choice = m[1] as WhatsappChoice;
  if (!CHOICES.includes(choice) || !UUID.test(m[2]!)) return null;
  return { choice, threadId: m[2]! };
}

const COLD_BUTTONS: readonly WhatsappButton[] = Object.freeze([
  Object.freeze({ label: BUTTON_YES_CALL_ME, choice: 'yes' as const }),
  Object.freeze({ label: BUTTON_NOT_INTERESTED, choice: 'no' as const }),
]);

/** M053: the one reply button of the tap follow-ups and the chat offer. */
const TAP_BUTTONS: readonly WhatsappButton[] = Object.freeze([
  Object.freeze({ label: BUTTON_CALL_ME_NOW, choice: 'now' as const }),
]);

export interface RenderContext {
  /** The public booking page (`<first WEB_ORIGIN>/book`) while it is open; null otherwise. */
  bookUrl?: string | null;
}

/**
 * A fixed reply by its code. `chat` is the model's checked words (text from the claim). Null for an
 * unknown code: the sender then fails the row (`unknown_code`) rather than send anything else.
 */
export function renderReply(
  code: string | null,
  handoffContact: string | null,
  chatText?: string | null,
  ctx: RenderContext = {},
): OutgoingReply | null {
  if (typeof code === 'string' && code.startsWith('lexy_')) {
    return lexyReply(code, { bookUrl: ctx.bookUrl ?? null });
  }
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
  const r = renderReply(code, handoffContact, text, ctx);
  // The team still sees what the link message said while the booking page is closed.
  if (r === null && code === 'lexy_link') return `${LEXY_LINK_LINE_1} ${LEXY_BOOK_PATH}\n${LEXY_LINK_LINE_2}`;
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
    const shown = ours ? panelText(kind, code, text, firstName, jobTitle, handoffContact, ctx) : (text ?? '');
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
