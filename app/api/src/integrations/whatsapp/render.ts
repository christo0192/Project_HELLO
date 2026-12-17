/**
 * whatsapp/render.ts: what each stored code says (M050). The database keeps codes only (W14); every
 * word comes from texts.ts (W21). Used by the sender (what goes to Meta) and by the candidate page's
 * panel (what the team reads).
 *
 * Buttons carry a payload `wa1:<choice>:<thread id>`, so a tap names its thread and its meaning
 * without any text. No number, name or message text is ever in a payload.
 */
import {
  BUTTON_NOT_INTERESTED,
  BUTTON_YES_CALL_ME,
  REPLY_FALLBACK,
  REPLY_HANDOFF,
  REPLY_LATE_YES,
  REPLY_MEDIA,
  REPLY_NO_MORE_DEFERRALS,
  REPLY_NOT_INTERESTED,
  REPLY_STOP,
  REPLY_TOMORROW,
  REPLY_YES_IN_HOURS,
  REPLY_YES_OUT_OF_HOURS,
  REPLY_YES_SOON,
  confirmationFor,
  renderTemplateBody,
  templateBodyForModel,
  withHandoff,
  type WhatsappButton,
  type WhatsappChoice,
  type WhatsappLane,
} from './texts.js';

export type OutgoingReply =
  | { kind: 'text'; body: string }
  | { kind: 'buttons'; body: string; buttons: readonly WhatsappButton[] };

const CHOICES: readonly WhatsappChoice[] = ['yes', 'no', 'tomorrow', 'stop', 'later', 'keep'];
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

/**
 * A fixed reply by its code. `chat` is the model's checked words (text from the claim). Null for an
 * unknown code: the sender then fails the row (`unknown_code`) rather than send anything else.
 */
export function renderReply(code: string | null, handoffContact: string | null, chatText?: string | null): OutgoingReply | null {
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
      return typeof chatText === 'string' && chatText.trim() !== '' ? { kind: 'text', body: chatText } : null;
    default:
      return null;
  }
}

/** What the team reads on the panel for one of our messages. */
export function panelText(
  kind: string,
  code: string | null,
  text: string | null,
  firstName: string | null,
  jobTitle: string | null,
  handoffContact: string | null,
): string {
  if (kind === 'template' && (code === 'warm' || code === 'cold')) {
    return renderTemplateBody(code as WhatsappLane, firstName ?? '', jobTitle ?? '');
  }
  if (code === 'chat') return text ?? '';
  const r = renderReply(code, handoffContact, text);
  return r === null ? '' : r.body;
}

/** The first message as the model may see it: no name (W18). */
export function modelTemplateText(lane: WhatsappLane, jobTitle: string | null): string {
  return templateBodyForModel(lane, jobTitle ?? '');
}

export interface PanelThread {
  id: string;
  job_title: string;
  lane: WhatsappLane;
  state: string;
  needs_team: boolean;
  messages: { id: string; at: string; from: 'christy' | 'candidate'; kind: string; text: string; status: string | null }[];
}

/** The panel body (W15) from whatsapp_candidate_view: codes rendered, unknown shapes dropped. */
export function whatsappPanelThreads(view: Record<string, unknown>, handoffContact: string | null): PanelThread[] {
  const firstName = typeof view.first_name === 'string' ? view.first_name : null;
  const threads = Array.isArray(view.threads) ? view.threads : [];
  const out: PanelThread[] = [];
  for (const raw of threads) {
    if (raw === null || typeof raw !== 'object') continue;
    const t = raw as Record<string, unknown>;
    if (typeof t.id !== 'string' || (t.lane !== 'warm' && t.lane !== 'cold')) continue;
    const jobTitle = typeof t.job_title === 'string' ? t.job_title : '';
    const messages: PanelThread['messages'] = [];
    for (const m of Array.isArray(t.messages) ? t.messages : []) {
      if (m === null || typeof m !== 'object') continue;
      const r = m as Record<string, unknown>;
      if (typeof r.id !== 'string' || typeof r.at !== 'string' || (r.from !== 'christy' && r.from !== 'candidate')) continue;
      const kind = typeof r.kind === 'string' ? r.kind : 'text';
      const code = typeof r.code === 'string' ? r.code : null;
      const text = typeof r.text === 'string' ? r.text : null;
      const shown = r.from === 'candidate'
        ? (text ?? '')
        : panelText(kind, code, text, firstName, jobTitle, handoffContact);
      messages.push({
        id: r.id,
        at: r.at,
        from: r.from,
        kind: kind === 'template' || kind === 'button' || kind === 'media' ? kind : 'text',
        text: shown,
        status: typeof r.status === 'string' ? r.status : null,
      });
    }
    out.push({
      id: t.id,
      job_title: jobTitle,
      lane: t.lane,
      state: typeof t.state === 'string' ? t.state : 'unknown',
      needs_team: t.needs_team === true,
      messages,
    });
  }
  return out;
}
