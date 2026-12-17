/**
 * Every text a candidate reads on WhatsApp, in one file (M050 ruling W21).
 *
 * Sources:
 * - The two first messages are the owner's FINAL wording (brief.md, owner 2026-12-16 ~23:50 IST),
 *   word for word. Do not edit them without the owner: Meta approves templates by exact body.
 * - The fixed replies marked "owner draft 1" are the owner's draft 1 replies (brief.md line 15),
 *   word for word. The fallback reply is ruling W16.
 * - Everything marked `owner confirmed 2026-12-17` is wording the owner read and accepted that day.
 * - Anything still marked `not yet confirmed` (three button labels) he has not seen yet.
 *
 * Plain English, no em dashes. Interactive reply button titles are at most 20 characters
 * (Meta's limit for reply buttons); template quick-reply labels are at most 25.
 */

/** What a button or a confirmation means, as a code. The inbound code maps these to state changes. */
export type WhatsappChoice =
  | 'yes'
  | 'no'
  | 'tomorrow'
  | 'stop'
  /** "Call me later" on the STOP confirmation (W11): keep the application, no do-not-call. */
  | 'later'
  /** "Call me" on a "not interested?" confirmation: the candidate does want the call. */
  | 'keep';

export interface WhatsappButton {
  /** The label the candidate sees. */
  label: string;
  choice: WhatsappChoice;
}

export type WhatsappLane = 'warm' | 'cold';

export interface WhatsappTemplate {
  /** Default Meta template name; WHATSAPP_TEMPLATE_WARM / WHATSAPP_TEMPLATE_COLD may override it. */
  name: string;
  /** Default language code; WHATSAPP_TEMPLATE_LANG may override it. */
  language: string;
  category: 'UTILITY' | 'MARKETING';
  /** The body exactly as submitted to Meta: {{1}} first name, {{2}} job title. */
  body: string;
  /** Quick-reply buttons in Meta order (index 0 first). */
  buttons: readonly [WhatsappButton, WhatsappButton];
  /** Sample values Meta requires when the template is submitted. Invented, not a real person. */
  samples: readonly [string, string];
}

// ---------------------------------------------------------------------------------------------
// First messages (owner FINAL wording, 2026-12-16 ~23:50 IST)
// ---------------------------------------------------------------------------------------------

export const WARM_TEMPLATE_BODY =
  "Hi {{1}}, this is Christy from Interview Kickstart. Thank you for your interest in the {{2}} role. I'll call you on this number in about 10 minutes for a short phone screening. The call is recorded so the hiring team can review it. If now isn't a good time, tap Call me tomorrow.";

export const COLD_TEMPLATE_BODY =
  "Hi {{1}}, this is Christy from Interview Kickstart. We came across your profile and we're hiring for a {{2}} role that may suit you. Can I call you for a short chat about it? The call is recorded so the hiring team can review it. I'll only call if you tap Yes.";

// Button labels (owner draft 1; the owner's final bodies name "Call me tomorrow" and "Yes").
export const BUTTON_CALL_ME_TOMORROW = 'Call me tomorrow';
export const BUTTON_DONT_CALL_ME = "Don't call me";
export const BUTTON_YES_CALL_ME = 'Yes, call me';
export const BUTTON_NOT_INTERESTED = 'Not interested';

const WARM: WhatsappTemplate = Object.freeze({
  name: 'christy_warm_before_call_v1',
  language: 'en',
  category: 'UTILITY',
  body: WARM_TEMPLATE_BODY,
  buttons: Object.freeze([
    Object.freeze({ label: BUTTON_CALL_ME_TOMORROW, choice: 'tomorrow' }),
    Object.freeze({ label: BUTTON_DONT_CALL_ME, choice: 'stop' }),
  ]) as readonly [WhatsappButton, WhatsappButton],
  samples: Object.freeze(['Priya', 'Sales Development Representative']) as readonly [string, string],
}) as WhatsappTemplate;

const COLD: WhatsappTemplate = Object.freeze({
  name: 'christy_cold_interest_v1',
  language: 'en',
  category: 'MARKETING',
  body: COLD_TEMPLATE_BODY,
  buttons: Object.freeze([
    Object.freeze({ label: BUTTON_YES_CALL_ME, choice: 'yes' }),
    Object.freeze({ label: BUTTON_NOT_INTERESTED, choice: 'no' }),
  ]) as readonly [WhatsappButton, WhatsappButton],
  samples: Object.freeze(['Priya', 'Sales Development Representative']) as readonly [string, string],
}) as WhatsappTemplate;

/** The Hello Christy (warm) message sent about 10 minutes before the first call. */
export function warmTemplate(): WhatsappTemplate {
  return WARM;
}

/** The New Lead (cold) question; Christy calls only after a Yes. */
export function coldTemplate(): WhatsappTemplate {
  return COLD;
}

export function templateFor(lane: WhatsappLane): WhatsappTemplate {
  return lane === 'warm' ? WARM : COLD;
}

/** Meta refuses empty parameters (m11): an empty first name becomes this (ruling W18). */
export const EMPTY_NAME_PARAMETER = 'there';
/** Job titles are cut to this many characters (m11). */
export const JOB_TITLE_PARAMETER_MAX = 60;
const FIRST_NAME_PARAMETER_MAX = 40;

/**
 * Meta refuses newlines, tabs and four or more spaces in a parameter (m11). Collapse all
 * whitespace and control characters to one space, trim, cut on a character boundary.
 */
function cleanParameter(value: unknown, max: number): string {
  if (typeof value !== 'string') return '';
  const flat = value
    .normalize('NFC')
    .replace(/[\u0000-\u001f\u007f-\u009f\u2028\u2029]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
  const chars = Array.from(flat);
  return chars.length > max ? chars.slice(0, max).join('').trim() : flat;
}

/** The two template parameters: {{1}} first name (or "there"), {{2}} job title. */
export function templateParameters(firstName: unknown, jobTitle: unknown): [string, string] {
  const name = cleanParameter(firstName, FIRST_NAME_PARAMETER_MAX) || EMPTY_NAME_PARAMETER;
  const title = cleanParameter(jobTitle, JOB_TITLE_PARAMETER_MAX) || 'open';
  return [name, title];
}

/** The body with its parameters filled, as the candidate reads it. */
export function renderTemplateBody(lane: WhatsappLane, firstName: unknown, jobTitle: unknown): string {
  const [name, title] = templateParameters(firstName, jobTitle);
  return templateFor(lane).body.replace('{{1}}', () => name).replace('{{2}}', () => title);
}

/** Placeholder that stands in for the first name whenever a body is stored or shown to the model (m9). */
export const NAME_PLACEHOLDER = '{name}';

/** The body with the job title filled and the name left as `{name}`: what the model may see (m9). */
export function templateBodyForModel(lane: WhatsappLane, jobTitle: unknown): string {
  const [, title] = templateParameters('', jobTitle);
  return templateFor(lane).body.replace('{{1}}', NAME_PLACEHOLDER).replace('{{2}}', () => title);
}

// ---------------------------------------------------------------------------------------------
// Fixed replies
// ---------------------------------------------------------------------------------------------

/** Owner draft 1: cold Yes inside calling hours. */
export const REPLY_YES_IN_HOURS = "Thank you. I'll call you shortly.";
/** Owner draft 1: cold Yes outside calling hours. */
export const REPLY_YES_OUT_OF_HOURS = "Thank you. I'll call you when our calling hours open at 9 AM.";
/**
 * owner confirmed 2026-12-17: cold Yes inside calling hours when the call cannot be "shortly" (another call
 * on this line today, the window closes soon; challenge m13, m17).
 */
export const REPLY_YES_SOON = "Thank you. I'll call you soon.";
/** Owner draft 1: Call me tomorrow. */
export const REPLY_TOMORROW = "No problem. I'll call you tomorrow instead.";
/** Owner draft 1: not interested. */
export const REPLY_NOT_INTERESTED = "Thanks for letting me know. We won't call you about this role.";
/** Owner draft 1: Don't call me, or STOP. */
export const REPLY_STOP = "Understood. You won't get any more calls or messages from us.";
/** Owner draft 1, ruling W16 word for word: anything else (and every chat failure). */
export const REPLY_FALLBACK =
  'Sorry, I can only read the buttons here. Please tap one of them, and our hiring team will see your message.';

/** owner confirmed 2026-12-17: a voice note, picture, video, document, sticker, location or contact. */
export const REPLY_MEDIA = 'I can only read typed messages here. Please type your answer or tap a button.';
/** owner confirmed 2026-12-17: a Yes after the cold question closed (late Yes). The team follows up. */
export const REPLY_LATE_YES = 'Thank you. Our hiring team will see your message and get back to you about this role.';
/** owner confirmed 2026-12-17: the model handed the question to the hiring team (chat). */
export const REPLY_HANDOFF = "I'll pass this to our hiring team, and they will get back to you.";
/**
 * owner confirmed 2026-12-17: asked whether she is a bot or an AI, and the model's own words did not say so.
 * Legal approved that Christy says yes when asked (owner 2026-12-16 ~23:55 IST).
 */
export const REPLY_AI_DISCLOSURE =
  "Yes, I'm an AI assistant at Interview Kickstart. Our hiring team can see this chat.";
/** owner confirmed 2026-12-17: a second "Call me tomorrow" in a cycle that already used two deferrals (W12). */
export const REPLY_NO_MORE_DEFERRALS =
  "I can't move the call again. Our hiring team will see your message.";

// ---------------------------------------------------------------------------------------------
// Confirmations: interactive messages with two reply buttons (W9, W11).
// ---------------------------------------------------------------------------------------------

/** not yet confirmed: label of the STOP confirmation's first button (ruling W11 names it). */
export const BUTTON_STOP_ALL_CALLS = 'Stop all calls';
/** owner confirmed 2026-12-17: label of the STOP confirmation's second button (ruling W11 names it). */
export const BUTTON_CALL_ME_LATER = 'Call me later';
/** not yet confirmed: "No, call me" on a "not interested?" confirmation. */
export const BUTTON_CALL_ME = 'Call me';
/** not yet confirmed: "keep today's call" on a "tomorrow instead?" confirmation. */
export const BUTTON_CALL_ME_TODAY = 'Call me today';

export interface WhatsappConfirmation {
  body: string;
  buttons: readonly [WhatsappButton, WhatsappButton];
}

/**
 * owner confirmed 2026-12-17: a STOP phrase inside a longer message (W11), or the model proposed `stop`.
 * "Stop all calls" = number-wide do-not-call; "Call me later" = keep this application.
 */
export const CONFIRM_STOP: WhatsappConfirmation = Object.freeze({
  body: 'Do you want us to stop all calls and messages to this number? If you only want a different time, tap Call me later.',
  buttons: Object.freeze([
    Object.freeze({ label: BUTTON_STOP_ALL_CALLS, choice: 'stop' }),
    Object.freeze({ label: BUTTON_CALL_ME_LATER, choice: 'later' }),
  ]) as readonly [WhatsappButton, WhatsappButton],
}) as WhatsappConfirmation;

/** owner confirmed 2026-12-17: the model proposed `yes` on a cold question (W9). Same buttons as the template. */
export const CONFIRM_YES: WhatsappConfirmation = Object.freeze({
  body: 'Just to check: shall I call you about this role? Please tap a button.',
  buttons: Object.freeze([
    Object.freeze({ label: BUTTON_YES_CALL_ME, choice: 'yes' }),
    Object.freeze({ label: BUTTON_NOT_INTERESTED, choice: 'no' }),
  ]) as readonly [WhatsappButton, WhatsappButton],
}) as WhatsappConfirmation;

/** owner confirmed 2026-12-17: the model proposed `no` (W9). */
export const CONFIRM_NO: WhatsappConfirmation = Object.freeze({
  body: 'Just to check: are you not interested in this role? Please tap a button.',
  buttons: Object.freeze([
    Object.freeze({ label: BUTTON_NOT_INTERESTED, choice: 'no' }),
    Object.freeze({ label: BUTTON_CALL_ME, choice: 'keep' }),
  ]) as readonly [WhatsappButton, WhatsappButton],
}) as WhatsappConfirmation;

/** owner confirmed 2026-12-17: the model proposed `tomorrow` (W9). */
export const CONFIRM_TOMORROW: WhatsappConfirmation = Object.freeze({
  body: 'Shall I call you tomorrow instead? Please tap a button.',
  buttons: Object.freeze([
    Object.freeze({ label: BUTTON_CALL_ME_TOMORROW, choice: 'tomorrow' }),
    Object.freeze({ label: BUTTON_CALL_ME_TODAY, choice: 'keep' }),
  ]) as readonly [WhatsappButton, WhatsappButton],
}) as WhatsappConfirmation;

export type ConfirmAction = 'yes' | 'no' | 'stop' | 'tomorrow';

/** The confirmation the code sends after the model proposed a state change (W9). */
export function confirmationFor(action: ConfirmAction): WhatsappConfirmation {
  switch (action) {
    case 'yes':
      return CONFIRM_YES;
    case 'no':
      return CONFIRM_NO;
    case 'stop':
      return CONFIRM_STOP;
    case 'tomorrow':
      return CONFIRM_TOMORROW;
  }
}

/**
 * Ruling W16: when WHATSAPP_HANDOFF_CONTACT is set, append " For anything else, write to <contact>."
 * Empty or blank contact: the text unchanged. The contact is flattened to one line.
 */
export function withHandoff(text: string, contact: string | null | undefined): string {
  const flat = typeof contact === 'string'
    ? contact.replace(/[\u0000-\u001f\u007f-\u009f\u2028\u2029]/g, ' ').replace(/\s+/g, ' ').trim()
    : '';
  if (flat === '') return text;
  const tail = flat.endsWith('.') ? flat.slice(0, -1) : flat;
  return `${text} For anything else, write to ${tail}.`;
}

/** Every fixed text a candidate can read, for tests and for the owner's review. */
export const ALL_CANDIDATE_TEXTS: readonly string[] = Object.freeze([
  WARM_TEMPLATE_BODY,
  COLD_TEMPLATE_BODY,
  BUTTON_CALL_ME_TOMORROW,
  BUTTON_DONT_CALL_ME,
  BUTTON_YES_CALL_ME,
  BUTTON_NOT_INTERESTED,
  REPLY_YES_IN_HOURS,
  REPLY_YES_OUT_OF_HOURS,
  REPLY_YES_SOON,
  REPLY_TOMORROW,
  REPLY_NOT_INTERESTED,
  REPLY_STOP,
  REPLY_FALLBACK,
  REPLY_MEDIA,
  REPLY_LATE_YES,
  REPLY_HANDOFF,
  REPLY_AI_DISCLOSURE,
  REPLY_NO_MORE_DEFERRALS,
  BUTTON_STOP_ALL_CALLS,
  BUTTON_CALL_ME_LATER,
  BUTTON_CALL_ME,
  BUTTON_CALL_ME_TODAY,
  CONFIRM_STOP.body,
  CONFIRM_YES.body,
  CONFIRM_NO.body,
  CONFIRM_TOMORROW.body,
]);
