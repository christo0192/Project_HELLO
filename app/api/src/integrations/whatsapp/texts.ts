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

import { slotDayLabel, slotTimeLabel } from './book-time.js';

/** What a button or a confirmation means, as a code. The inbound code maps these to state changes. */
export type WhatsappChoice =
  | 'yes'
  | 'no'
  | 'tomorrow'
  | 'stop'
  /** "Call me later" on the STOP confirmation (W11): keep the application, no do-not-call. */
  | 'later'
  /** "Call me" on a "not interested?" confirmation: the candidate does want the call. */
  | 'keep'
  /**
   * M053 "Call me now" (tap to call). Only a button payload carries it: the inbound code turns it into
   * `{ choice: 'yes', tap: true }`, so the database never sees `now` as a choice.
   */
  | 'now'
  /** M063 "book a call time": a pick-list row (`wa1:pk<slot>:`); SQL only asks back, never books. */
  | 'pick'
  /** M063: "Yes, call then" (`wa1:at<slot>:`), the only tap that books (rulings X4). */
  | 'at'
  /** M063: "Other times" / "Change time" (`wa1:times:`): send the pick list. */
  | 'times'
  /** M063: "Cancel this time" (`wa1:unbook:`): cancel the WhatsApp booking, today's tomorrow deferral. */
  | 'unbook'
  /** M066 "Natural chat": the first, second or third application of a "which one is this about?" message. */
  | 'rolea'
  | 'roleb'
  | 'rolec';

export interface WhatsappButton {
  /** The label the candidate sees. */
  label: string;
  choice: WhatsappChoice;
  /** M063: the IST slot (YYYYMMDDHHMI) of an `at` button; absent on every other button (today's payload). */
  slot?: string;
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
/** not yet confirmed: the candidate had already tapped Yes when the typed words were read. */
export const REPLY_ALREADY_YES = "Thank you. I'll call you within our calling hours, 9 AM to 9 PM.";
/** not yet confirmed: the same after Not interested. */
export const REPLY_ALREADY_NO = 'Thanks for letting me know.';
/** not yet confirmed (polish round P1): "tomorrow" again after the tomorrow reply already went. */
export const REPLY_ALREADY_TOMORROW = "Noted. I'll call you tomorrow, within calling hours.";

/** Owner draft 1, ruling W16 word for word: anything else (and every chat failure). */
export const REPLY_FALLBACK =
  'Sorry, I can only read the buttons here. Please tap one of them, and our hiring team will see your message.';

/** owner confirmed 2026-12-17: a voice note, picture, video, document, sticker, location or contact. */
export const REPLY_MEDIA = 'I can only read typed messages here. Please type your answer or tap a button.';
/** owner confirmed 2026-12-17: a Yes after the cold question closed (late Yes). The team follows up. */
export const REPLY_LATE_YES = 'Thank you. Our hiring team will see your message and get back to you about this role.';
/**
 * owner confirmed 2026-12-17 (~22:15 IST, "2. yes"): what BOTH bots say when they cannot answer from the
 * approved facts. Word for word as he wrote it, with no final full stop. It replaced "I'll pass this to
 * our hiring team, and they will get back to you." (M052: there is no team inbox, so no promise of a reply).
 */
export const REPLY_HANDOFF = "I don't have that detail right now, but I can help with questions about the role or the next step";
/** owner confirmed 2026-12-17: the same approved line under the name Lexy's code uses (M052 design 4.7). */
export const REPLY_NO_DETAIL = REPLY_HANDOFF;

/** not yet confirmed (simulation round S2): the no-detail line when the previous bot message was the approved one. */
export const REPLY_NO_DETAIL_V2 =
  "I'm sorry, I don't have the answer to that one either. Is there anything else about the role or the next step I can help with?";
/** not yet confirmed (simulation round S2): the no-detail line when the previous bot message was V2. */
export const REPLY_NO_DETAIL_V3 = "That's not something I can answer here. You can still ask me about the role or the next step.";
/** The three no-detail lines in turn (both bots), so the same fixed line never goes twice in a row. V1 is the owner's. */
export const NO_DETAIL_VARIANTS: readonly string[] = Object.freeze([REPLY_NO_DETAIL, REPLY_NO_DETAIL_V2, REPLY_NO_DETAIL_V3]);

/** not yet confirmed (simulation wave 2): the three no-detail lines in Hinglish, for a Hinglish message. */
export const NO_DETAIL_VARIANTS_HINGLISH: readonly string[] = Object.freeze([
  'Mere paas abhi yeh detail nahi hai, lekin role ya agle step ke baare mein main madad kar sakti hoon.',
  'Sorry, iska jawab bhi mere paas nahi hai. Role ya agle step ke baare mein kuch aur poochna ho to bataiye.',
  'Yeh main yahan nahi bata sakti. Aap role ya agle step ke baare mein pooch sakte hain.',
]);
/** not yet confirmed (simulation wave 2): the three no-detail lines in Hindi, for a message in Devanagari. */
export const NO_DETAIL_VARIANTS_HINDI: readonly string[] = Object.freeze([
  'अभी मेरे पास यह जानकारी नहीं है, लेकिन रोल या अगले कदम के बारे में मैं मदद कर सकती हूँ।',
  'माफ़ कीजिए, इसका जवाब भी मेरे पास नहीं है। रोल या अगले कदम के बारे में कुछ और पूछना हो तो बताइए।',
  'यह मैं यहाँ नहीं बता सकती। आप रोल या अगले कदम के बारे में पूछ सकते हैं।',
]);

export type ChatLanguage = 'en' | 'hinglish' | 'hi';
const HINGLISH_WORDS = new Set(['hai', 'hain', 'kya', 'nahi', 'nhi', 'kitna', 'kitni', 'kaise', 'kab', 'kahan', 'mujhe', 'aap', 'aapka', 'batao', 'bataiye', 'hoga', 'hogi', 'karna', 'karu', 'yaar', 'bhai', 'chahiye', 'milega', 'milegi', 'kuch', 'mein', 'toh', 'bhi', 'abhi', 'kaam', 'theek', 'acha', 'accha', 'ji', 'haan', 'na', 'ka', 'ki', 'ke', 'se', 'ko', 'par',
  // Simulation 2026-12-22 (minor): short Hinglish read as English ("toh main select ho gaya samjhu?",
  // "phone haath me hai, ring hone do", "in-hand kitna aayega"). Words that are not English words.
  'ho', 'gaya', 'gayi', 'gaye', 'hoon', 'hu', 'raha', 'rahi', 'rahe', 'aayega', 'aayegi', 'hone', 'hona', 'samjhu', 'samjha',
  'karo', 'kar', 'lo', 'diya', 'dijiye', 'kijiye', 'sakte', 'sakti', 'wala', 'wali', 'haath', 'mera', 'meri', 'mere', 'tum',
  'aapko', 'kal', 'aaj', 'pehle', 'baad']);

/** M066: the same list for the language of a whole chat (natural-manners.ts `chatVoiceOf`, 0261). */
export function isHinglishWord(word: string): boolean {
  return HINGLISH_WORDS.has(word);
}
export const HINGLISH_WORD_LIST: readonly string[] = Object.freeze([...HINGLISH_WORDS]);

/** The language of the candidate's message, by code: Devanagari is Hindi; two or more Hinglish words, Hinglish. */
export function chatLanguageOf(text: string | null | undefined): ChatLanguage {
  const t = typeof text === 'string' ? text : '';
  if (/[\u0900-\u097f]/.test(t)) return 'hi';
  const words = t.toLowerCase().match(/[a-z]+/g) ?? [];
  return words.filter((w) => HINGLISH_WORDS.has(w)).length >= 2 ? 'hinglish' : 'en';
}

/** The no-detail line number (0, 1, 2) of a text in any language, or -1. */
export function noDetailIndex(text: string | null | undefined): number {
  const t = typeof text === 'string' ? text.trim() : '';
  for (const list of [NO_DETAIL_VARIANTS, NO_DETAIL_VARIANTS_HINGLISH, NO_DETAIL_VARIANTS_HINDI]) {
    const i = list.indexOf(t);
    if (i >= 0) return i;
  }
  return -1;
}

/** Which no-detail line comes next after `lastBotText` (never the same one twice in a row). */
export function nextNoDetailIndex(lastBotText: string | null | undefined, duplicate = false): number {
  const i = noDetailIndex(lastBotText);
  if (i >= 0) return (i + 1) % 3;
  return duplicate ? 1 : 0;
}

/** The no-detail line `index` in the candidate's language. */
export function noDetailText(index: number, language: ChatLanguage): string {
  const list = language === 'hi' ? NO_DETAIL_VARIANTS_HINDI : language === 'hinglish' ? NO_DETAIL_VARIANTS_HINGLISH : NO_DETAIL_VARIANTS;
  return list[((index % 3) + 3) % 3];
}

/** The words already say she has no detail (any of the three languages). */
// Simulation 2026-12-22: also "can't discuss / comment / provide / give", and "unknown" (the model's action name,
// which it sometimes says: "that's unknown from my side").
const SAYS_NO_DETAIL = /\b(?:don'?t|do not|doesn'?t)\s+have\b|\bno\s+(?:detail|details|information|info)\b|\bnot\s+sure\b|\bcan'?t\s+(?:share|say|tell|confirm|answer|discuss|comment|provide|give|see|check|access)\b|\bunknown\b|\bnahi\s+(?:pata|hai|bata)\b|\bnahi\s+hai\b|\u091c\u093e\u0928\u0915\u093e\u0930\u0940\s*\u0928\u0939\u0940\u0902|\u0928\u0939\u0940\u0902\s*\u0939\u0948/i;

/**
 * Simulation round S4: checked words are enough on their own (no fixed line after them) when they say she
 * has no detail, or are long enough to answer part of the question (8 words or more).
 */
export function wordsStandAlone(words: string): boolean {
  return SAYS_NO_DETAIL.test(words) || words.trim().split(/\s+/).length >= 8;
}

/**
 * Simulation 2026-12-22 (problems 3, 9, 10): the words already say she has no detail. A no-detail answer
 * (Christy's handoff, Lexy's unknown) goes with only her words when they say so, or when the candidate asked
 * nothing (a thank-you); otherwise the no-detail line follows them, however long they are.
 */
export function saysNoDetail(words: string): boolean {
  return SAYS_NO_DETAIL.test(words);
}

// ---------------------------------------------------------------------------------------------
// Simulation 2026-12-22 fixes. Every text here is not yet confirmed (the owner has not read them).
// ---------------------------------------------------------------------------------------------

/**
 * not yet confirmed (simulation 2026-12-22, problem 1): Christy's chat limit, said once a day; then quiet that day.
 * Review of #680: no "until tomorrow", because the API does not know whether the day's limit (20) or the cycle's
 * (60, which does not reset tomorrow) was reached.
 */
export const REPLY_CHAT_LIMIT = "I've answered all I can in this chat, so I'll stop replying here for now.";
/** not yet confirmed (problem 1): the same in Hinglish. */
export const REPLY_CHAT_LIMIT_HINGLISH = 'Is chat mein jitna bata sakti thi, bata diya hai, isliye abhi ke liye yahan reply nahi karungi.';
/** not yet confirmed (problem 1): the same in Hindi (Devanagari). */
export const REPLY_CHAT_LIMIT_HINDI = 'इस चैट में मैं जितना बता सकती थी, बता दिया है, इसलिए फ़िलहाल यहाँ जवाब नहीं दूँगी।';
/** not yet confirmed (problem 1): added when a call is planned (the call status allows "I'll call"). */
export const REPLY_CHAT_LIMIT_CALL = "I'll still call you within calling hours.";
/** not yet confirmed (problem 1): the same in Hinglish. */
export const REPLY_CHAT_LIMIT_CALL_HINGLISH = 'Calling hours mein main aapko call zaroor karungi.';
/** not yet confirmed (problem 1): the same in Hindi. */
export const REPLY_CHAT_LIMIT_CALL_HINDI = 'कॉलिंग के समय में मैं आपको कॉल ज़रूर करूँगी।';
/** not yet confirmed (problem 1): added on an open cold question (she calls only after a Yes). */
export const REPLY_CHAT_LIMIT_ASK = "If you'd like the call, tap *Yes, call me* on my first message.";
/** not yet confirmed (problem 1): the same in Hinglish. */
export const REPLY_CHAT_LIMIT_ASK_HINGLISH = 'Call chahiye to mere pehle message mein *Yes, call me* tap kijiye.';
/** not yet confirmed (problem 1): the same in Hindi. */
export const REPLY_CHAT_LIMIT_ASK_HINDI = 'कॉल चाहिए तो मेरे पहले मैसेज में Yes, call me दबाइए।';

/**
 * The chat limit line in the candidate's language. `call`: 'promise' when a call is planned, 'ask' on an
 * open cold question, 'none' otherwise (no call is mentioned).
 */
export function chatLimitText(language: ChatLanguage, call: 'promise' | 'ask' | 'none'): string {
  const base = language === 'hi' ? REPLY_CHAT_LIMIT_HINDI : language === 'hinglish' ? REPLY_CHAT_LIMIT_HINGLISH : REPLY_CHAT_LIMIT;
  if (call === 'none') return base;
  const tail = call === 'promise'
    ? (language === 'hi' ? REPLY_CHAT_LIMIT_CALL_HINDI : language === 'hinglish' ? REPLY_CHAT_LIMIT_CALL_HINGLISH : REPLY_CHAT_LIMIT_CALL)
    : (language === 'hi' ? REPLY_CHAT_LIMIT_ASK_HINDI : language === 'hinglish' ? REPLY_CHAT_LIMIT_ASK_HINGLISH : REPLY_CHAT_LIMIT_ASK);
  return `${base} ${tail}`;
}

/**
 * not yet confirmed (problem 6, Call me now off): the candidate asked for the call this minute on a thread
 * where a call is planned, in Hinglish. English is the existing M053 tap "soon" text, word for word.
 */
export const REPLY_CALL_SOON_HINGLISH = 'Shukriya. Main isi minute call nahi kar sakti, lekin 9 AM se 9 PM ke beech jaldi se jaldi call karungi.';
/** not yet confirmed (problem 6): the same in Hindi. */
export const REPLY_CALL_SOON_HINDI = 'शुक्रिया। मैं इसी मिनट कॉल नहीं कर सकती, लेकिन सुबह 9 से रात 9 बजे के बीच जल्द से जल्द कॉल करूँगी।';

/** Problem 6: "call me now" typed in a sentence with Call me now off, in the candidate's language. */
export function callSoonText(language: ChatLanguage): string {
  return language === 'hi' ? REPLY_CALL_SOON_HINDI : language === 'hinglish' ? REPLY_CALL_SOON_HINGLISH : REPLY_TAP_SOON;
}

/**
 * not yet confirmed (problem 6, Call me now on): "call me now" typed inside a longer message within the
 * 30-minute offer gap. The sentence itself does not act (rulings D2), no second button goes (R-1) and the line
 * names no button (FX-2): it says what does act, the words on their own (asksForCallNow).
 */
export const REPLY_TAP_JUST_WORDS = 'To get my call now, please send just these words on their own: call me now';
/** not yet confirmed (problem 6): the same in Hinglish. */
export const REPLY_TAP_JUST_WORDS_HINGLISH = 'Abhi call ke liye bas yeh shabd alag message mein bhejiye: call me now';
/** not yet confirmed (problem 6): the same in Hindi. */
export const REPLY_TAP_JUST_WORDS_HINDI = 'अभी कॉल के लिए बस ये शब्द अलग मैसेज में भेजिए: call me now';

export function tapJustWordsText(language: ChatLanguage): string {
  return language === 'hi' ? REPLY_TAP_JUST_WORDS_HINDI : language === 'hinglish' ? REPLY_TAP_JUST_WORDS_HINGLISH : REPLY_TAP_JUST_WORDS;
}

/**
 * The words to send instead of the no-detail line, or instead of words identical to the previous bot
 * message: the next variant after the last bot message, in English. Null: the approved line (by its code).
 */
export function nextNoDetailWords(lastBotText: string | null | undefined, duplicate = false): string | null {
  const i = nextNoDetailIndex(lastBotText, duplicate);
  return i === 0 ? null : NO_DETAIL_VARIANTS[i];
}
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

// ---------------------------------------------------------------------------------------------
// M053 "Call me now" (tap to call). Every text here is a PROPOSAL the owner and Legal have not read.
// Fixed replies are English (a tap has no language); the chat offer follows the candidate's language.
// The 9 AM / 9 PM in the texts are the calling window (phone_ist_window_open: 09:00 to 21:00 IST).
// ---------------------------------------------------------------------------------------------

/** not yet confirmed (M053 design 4.3): the reply button and the tap template's first quick reply. */
export const BUTTON_CALL_ME_NOW = 'Call me now';

/**
 * The warm notice with the Call me now button, Meta template `christy_warm_tap_v1`: the owner's wording, word
 * for word as Meta holds it (approved by Meta as UTILITY on 2026-12-23; Legal has not confirmed it yet, so the
 * spec below keeps `approved: false`). Candidates receive Meta's copy; this one is what the chat model is given
 * as Christy's earlier message, so the words must stay the same. (The staff panel does not show it yet: its
 * read, whatsapp_thread_messages, reports a tap notice as the plain warm notice.) One difference on purpose: Meta's copy has typographic apostrophes,
 * this one plain ones (the house rule for every candidate-facing text here, and what the reply filters expect).
 * "about two hours" follows whatsapp_control.tap_wait_minutes (120).
 */
export const WARM_TAP_TEMPLATE_BODY =
  "Hi {{1}}, Christy here from Interview Kickstart. We appreciate you taking the time to apply for the {{2}} role! Would a quick phone screening call now work for you? If so, tap Call me now below and I'll call you in a couple of minutes. If now isn't a good time, that's completely okay. I'll call you in about two hours.\n\nI call between 9 AM and 9 PM. If it's later than that, I'll call after 9 AM tomorrow. \n\n_The call will be recorded for the hiring team to review_\n\nAwaiting your response!!\n\nRegards,\nTA Team,\nInterview Kickstart";

/** not yet confirmed (M053): a tap that is being dialled now. */
export const REPLY_TAP_CALLING = 'Calling you now. Your phone should ring within a couple of minutes.';
/** not yet confirmed (M053): a tap that cannot be dialled this minute (hold, halt, pacing, prerequisites). */
export const REPLY_TAP_SOON = "Thank you. I can't call you this minute, but I'll call you as soon as I can, between 9 AM and 9 PM.";
/** not yet confirmed (M053): a tap outside calling hours. */
export const REPLY_TAP_OUT_OF_HOURS = "Thank you. I can call only between 9 AM and 9 PM. I'll call you after 9 AM.";
/** not yet confirmed (M053): a tap after today's dials for this person are used up. */
export const REPLY_TAP_TOMORROW = "Thank you. I can't call you again today, so I'll call you tomorrow between 9 AM and 9 PM.";
/** not yet confirmed (M053): a tap while a call is already booked. */
export const REPLY_TAP_BOOKED = "You already have a call booked with me. I'll call you then.";
/** not yet confirmed (M053): a tap that can never be served (closed, do-not-call, call limits); the team sees it. */
export const REPLY_TAP_CLOSED = "Sorry, I can't call you about this role now. Our hiring team will see your message.";
/** not yet confirmed (M053): the call after a tap was not answered; sent with the Call me now button. */
export const REPLY_TAP_MISSED = "Sorry I missed you. Tap Call me now when you're free and I'll call you again.";
/** owner confirmed 2026-12-29 (0270): the call broke off while they were on the line; sent with the Call me now button. */
export const REPLY_CALL_CUT_OFF = "Looks like our call got cut off. Tap Call me now when you're free and I'll call you back.";
/** not yet confirmed (M053): no call could be placed within the tap's 10 minutes; sent with the button. */
export const REPLY_TAP_LAPSED = "Sorry, I couldn't call you just now. Tap Call me now when you're free and I'll try again.";
/** not yet confirmed (M053): the chat offer when the candidate wants the call now (English), with the button. */
export const REPLY_TAP_OFFER = 'Shall I call you now? Tap Call me now and your phone will ring within a couple of minutes.';
/** not yet confirmed (M053): the same offer in Hinglish. */
export const REPLY_TAP_OFFER_HINGLISH = 'Kya main abhi call karun? Call me now tap kijiye, do-teen minute mein phone aayega.';
/** not yet confirmed (M053): the same offer in Hindi (Devanagari). */
export const REPLY_TAP_OFFER_HINDI = 'क्या मैं अभी कॉल करूँ? Call me now दबाइए, दो-तीन मिनट में फ़ोन आएगा।';

/** not yet confirmed (M053 FX-2): inside the 30-minute offer gap, when the model gave no words of its own; no button. */
export const REPLY_TAP_GAP = "You can type 'call me now' whenever you're free and I'll call you.";
/** not yet confirmed (M053 FX-2): the same gap line in Hinglish. */
export const REPLY_TAP_GAP_HINGLISH = "Jab bhi aap free hon, 'call me now' type kar dijiye, main aapko call kar lungi.";
/** not yet confirmed (M053 FX-2): the same gap line in Hindi (Devanagari). */
export const REPLY_TAP_GAP_HINDI = "जब भी आप फ़्री हों, 'call me now' लिख दीजिए, मैं आपको कॉल कर लूँगी।";

/** The gap line in the candidate's language: never mentions a button (it goes without one). */
export function tapGapText(language: ChatLanguage): string {
  return language === 'hi' ? REPLY_TAP_GAP_HINDI : language === 'hinglish' ? REPLY_TAP_GAP_HINGLISH : REPLY_TAP_GAP;
}

/** The chat offer in the candidate's language (chatLanguageOf); always sent with the Call me now button. */
export function tapOfferText(language: ChatLanguage): string {
  return language === 'hi' ? REPLY_TAP_OFFER_HINDI : language === 'hinglish' ? REPLY_TAP_OFFER_HINGLISH : REPLY_TAP_OFFER;
}

/** Every M053 tap text a candidate can read, for tests and for the owner's review. */
export const TAP_CANDIDATE_TEXTS: readonly string[] = Object.freeze([
  WARM_TAP_TEMPLATE_BODY,
  BUTTON_CALL_ME_NOW,
  REPLY_TAP_CALLING,
  REPLY_TAP_SOON,
  REPLY_TAP_OUT_OF_HOURS,
  REPLY_TAP_TOMORROW,
  REPLY_TAP_BOOKED,
  REPLY_TAP_CLOSED,
  REPLY_TAP_MISSED,
  REPLY_CALL_CUT_OFF,
  REPLY_TAP_LAPSED,
  REPLY_TAP_OFFER,
  REPLY_TAP_OFFER_HINGLISH,
  REPLY_TAP_OFFER_HINDI,
  REPLY_TAP_GAP,
  REPLY_TAP_GAP_HINGLISH,
  REPLY_TAP_GAP_HINDI,
]);

// ---------------------------------------------------------------------------------------------
// M063 "book a call time": the candidate picks the time of Christy's call on WhatsApp (today or the next
// 3 days, 9 AM to 9 PM). Christy always asks before she books; only "Yes, call then" books. English only
// in v1. {day} and {time} are filled by code (bookText) from the slot code chose, never by the model.
// Owner / Legal notes: the call can come a few minutes after the booked time; a slot held through a halt
// may be dialled later in the normal order (today's behaviour for every booking).
// ---------------------------------------------------------------------------------------------

/** not yet confirmed (M063): the ask's button that books the asked time. */
export const BUTTON_BOOK_YES = 'Yes, call then';
/** not yet confirmed (M063): the ask's and the cancel reply's button that sends the pick list. */
export const BUTTON_OTHER_TIMES = 'Other times';
/** not yet confirmed (M063): the booked reply's button that sends the pick list. */
export const BUTTON_CHANGE_TIME = 'Change time';
/** not yet confirmed (M063): the booked reply's button that cancels the booked time. */
export const BUTTON_CANCEL_TIME = 'Cancel this time';
/** not yet confirmed (M063): the button that opens the pick list. */
export const BUTTON_SEE_TIMES = 'See times';
/** not yet confirmed (M063): the ask after a typed time or a list row, with Yes, call then and Other times. */
export const REPLY_BOOK_ASK = 'Shall I call you on {day} at {time}? Please tap Yes, call then, or Other times to pick another time.';
/** not yet confirmed (M063): the time was booked (Yes, call then), with Change time and Cancel this time. */
export const REPLY_BOOK_OK = "Done. I'll call you on {day}, around {time}. To move it, tap Change time.";
/** not yet confirmed (M063): the booked time was moved to a new one. */
export const REPLY_BOOK_MOVED = "Done. I've moved your call to {day}, around {time}. To move it again, tap Change time.";
/** not yet confirmed (M063): the candidate asks for the time that is already booked, or cancel is refused. */
export const REPLY_BOOK_HAVE = 'Your call is booked for {day}, around {time}. To move it, tap Change time.';
/** not yet confirmed (M063): a call booked on a call or by the team cannot be moved here; the team sees it. */
export const REPLY_BOOK_TAKEN = "You already have a call booked for {day}, around {time}. I can't change it here. Our hiring team will see your message.";
/** not yet confirmed (M063): the booked time was cancelled (Cancel this time); the call moves to tomorrow. */
export const REPLY_BOOK_CANCELLED = "Done, I've cancelled that time. I'll call you tomorrow instead, between 9 AM and 9 PM. To pick a time yourself, tap Other times.";
/** not yet confirmed (M063): the pick list (Other times, Change time, or a message the reader could not read). */
export const REPLY_BOOK_LIST = 'Which time suits you? Tap See times to pick one, or type a time, for example: tomorrow 11 am.';
/** not yet confirmed (M063): the pick list after a time that cannot be booked (past, too soon, full). */
export const REPLY_BOOK_LIST_NOT_FREE = "Sorry, I can't book that time. Tap See times to pick another time.";
/** not yet confirmed (M063): the pick list after Yes, call then on a time that was no longer free. */
export const REPLY_BOOK_LIST_GONE = 'Sorry, that time is no longer free. Tap See times to pick another time.';
/** not yet confirmed (M063): the pick list after a time outside calling hours. */
export const REPLY_BOOK_LIST_HOURS = 'I can call only between 9 AM and 9 PM. Tap See times to pick a time.';
/** not yet confirmed (M063): the pick list after a day more than 3 days ahead. */
export const REPLY_BOOK_LIST_FAR = 'I can book a call only for today or the next 3 days. Tap See times to pick a time.';
/** not yet confirmed (M063): the one no-promise refusal (cannot book now, or booking switched off); the team sees it. */
export const REPLY_BOOK_NONE = "Sorry, I can't book a call time for you right now. Our hiring team will see your message.";

/** Every M063 booking text a candidate can read, for tests and for the owner's review. */
export const BOOK_CANDIDATE_TEXTS: readonly string[] = Object.freeze([
  BUTTON_BOOK_YES,
  BUTTON_OTHER_TIMES,
  BUTTON_CHANGE_TIME,
  BUTTON_CANCEL_TIME,
  BUTTON_SEE_TIMES,
  REPLY_BOOK_ASK,
  REPLY_BOOK_OK,
  REPLY_BOOK_MOVED,
  REPLY_BOOK_HAVE,
  REPLY_BOOK_TAKEN,
  REPLY_BOOK_CANCELLED,
  REPLY_BOOK_LIST,
  REPLY_BOOK_LIST_NOT_FREE,
  REPLY_BOOK_LIST_GONE,
  REPLY_BOOK_LIST_HOURS,
  REPLY_BOOK_LIST_FAR,
  REPLY_BOOK_NONE,
]);

/** A booking text with {day} and {time} filled by code from `slot` (IST YYYYMMDDHHMI), never by the model. */
export function bookText(template: string, slot: string): string {
  return template.split('{day}').join(slotDayLabel(slot)).split('{time}').join(slotTimeLabel(slot));
}

// ---------------------------------------------------------------------------------------------
// Lexy (M052): the WhatsApp invite to the AI interview on Google Meet, and her fixed replies.
// Interface for the sender and the inbound code: C:/tmp/m051-whatsapp-both/if-words.md.
// ---------------------------------------------------------------------------------------------

/**
 * Every Meta template this number sends. `warm` and `cold` are Christy's, the `lexy_*` ones Lexy's.
 * `warm_tap` (M053) is Christy's warm notice with the Call me now button; NO default name: it is sent
 * only while WHATSAPP_TEMPLATE_WARM_TAP names an approved template.
 */
export type WhatsappTemplateKey = WhatsappLane | 'lexy_invite' | 'lexy_reminder' | 'warm_tap';

/** One template button in Meta order. A URL button sends nothing back; it opens the page. */
export type WhatsappTemplateButtonSpec =
  | { readonly type: 'quick_reply'; readonly index: number; readonly label: string; readonly choice: WhatsappChoice }
  | { readonly type: 'url'; readonly index: number; readonly label: string; readonly path: '/book' };

/** A template in the shape every key shares (Christy's two quick replies, or Lexy's URL button + quick reply). */
export interface WhatsappTemplateSpec {
  key: WhatsappTemplateKey;
  /**
   * Default Meta template name. Empty means "no default": the template is used only when its
   * environment override is set (the Lexy reminder, ruling R5).
   */
  name: string;
  language: string;
  category: 'UTILITY' | 'MARKETING';
  /** The body exactly as submitted to Meta: {{1}} first name, {{2}} job title. */
  body: string;
  buttons: readonly WhatsappTemplateButtonSpec[];
  /** Invented sample values Meta requires when the template is submitted. */
  samples: readonly [string, string];
  /** The setting that overrides `name`. */
  envName:
    | 'WHATSAPP_TEMPLATE_WARM'
    | 'WHATSAPP_TEMPLATE_COLD'
    | 'WHATSAPP_TEMPLATE_LEXY_INVITE'
    | 'WHATSAPP_TEMPLATE_LEXY_REMINDER'
    | 'WHATSAPP_TEMPLATE_WARM_TAP';
  /** The owner and Legal approved the body. */
  approved: boolean;
}

/**
 * owner FINAL wording, Legal approved (brief.md, owner 2026-12-17 ~22:15 IST "1. yes"), word for word:
 * Lexy's first message. Meta approves templates by exact body: do not edit without the owner.
 */
export const LEXY_INVITE_TEMPLATE_BODY =
  "Hi {{1}}, this is Lexy, from Interview Kickstart. You're invited to the next step for the {{2}} role: an online interview on Google Meet. It is recorded so the hiring team can review it. Tap below to pick a time, or reply here with any questions.";

/**
 * owner confirmed 2026-12-17 (~22:30 IST, checked with Legal, FINAL): the reminder, once, 48 hours after the
 * invite when nothing is booked. Ruling R5 still holds: planned only when WHATSAPP_TEMPLATE_LEXY_REMINDER
 * is set (the Meta name of the approved template); no default name.
 */
export const LEXY_REMINDER_TEMPLATE_BODY =
  'Hi {{1}}, this is Lexy, from Interview Kickstart. Your online interview on Google Meet for the {{2}} role is not booked yet. Tap below to pick a time, or reply here with any questions.';

/** owner confirmed 2026-12-17 (~22:30 IST, checked with Legal, FINAL): the invite's URL button, opens /book. */
export const BUTTON_PICK_A_TIME = 'Pick a time';
/** not yet confirmed: first button of Lexy's STOP confirmation (number-wide stop, as Christy's). */
export const BUTTON_STOP_ALL_MESSAGES = 'Stop all messages';
/** not yet confirmed: second button of Lexy's confirmations (keep this invite, no state change). */
export const BUTTON_KEEP_THE_INVITE = 'Keep the invite';

/** The path the URL button and the link message open: the public booking page. */
export const LEXY_BOOK_PATH = '/book' as const;

const LEXY_INVITE: WhatsappTemplateSpec = Object.freeze({
  key: 'lexy_invite',
  name: 'lexy_r1_invite_v1',
  language: 'en',
  category: 'UTILITY',
  body: LEXY_INVITE_TEMPLATE_BODY,
  buttons: Object.freeze([
    Object.freeze({ type: 'url', index: 0, label: BUTTON_PICK_A_TIME, path: LEXY_BOOK_PATH }),
    Object.freeze({ type: 'quick_reply', index: 1, label: BUTTON_NOT_INTERESTED, choice: 'no' }),
  ]) as readonly WhatsappTemplateButtonSpec[],
  samples: Object.freeze(['Rohan', 'Inside Sales Associate']) as readonly [string, string],
  envName: 'WHATSAPP_TEMPLATE_LEXY_INVITE',
  approved: true,
}) as WhatsappTemplateSpec;

const LEXY_REMINDER: WhatsappTemplateSpec = Object.freeze({
  key: 'lexy_reminder',
  name: '',
  language: 'en',
  category: 'UTILITY',
  body: LEXY_REMINDER_TEMPLATE_BODY,
  buttons: LEXY_INVITE.buttons,
  samples: Object.freeze(['Rohan', 'Inside Sales Associate']) as readonly [string, string],
  envName: 'WHATSAPP_TEMPLATE_LEXY_REMINDER',
  approved: true,
}) as WhatsappTemplateSpec;

function christySpec(lane: WhatsappLane): WhatsappTemplateSpec {
  const t = templateFor(lane);
  return {
    key: lane,
    name: t.name,
    language: t.language,
    category: t.category,
    body: t.body,
    buttons: t.buttons.map((b, index) => ({ type: 'quick_reply' as const, index, label: b.label, choice: b.choice })),
    samples: t.samples,
    envName: lane === 'warm' ? 'WHATSAPP_TEMPLATE_WARM' : 'WHATSAPP_TEMPLATE_COLD',
    approved: true,
  };
}

const CHRISTY_SPECS: Readonly<Record<WhatsappLane, WhatsappTemplateSpec>> = Object.freeze({
  warm: Object.freeze(christySpec('warm')),
  cold: Object.freeze(christySpec('cold')),
});

/**
 * M053: the warm notice with the Call me now button (in Meta since 2026-12-23). Empty `name` = no default:
 * sent only while WHATSAPP_TEMPLATE_WARM_TAP names the approved Meta template (client.ts templateNameFor).
 * Quick replies in Meta order: Call me now (0), Call me tomorrow (1), Don't call me (2).
 */
const WARM_TAP: WhatsappTemplateSpec = Object.freeze({
  key: 'warm_tap',
  name: '',
  language: 'en',
  category: 'UTILITY',
  body: WARM_TAP_TEMPLATE_BODY,
  buttons: Object.freeze([
    Object.freeze({ type: 'quick_reply', index: 0, label: BUTTON_CALL_ME_NOW, choice: 'now' }),
    Object.freeze({ type: 'quick_reply', index: 1, label: BUTTON_CALL_ME_TOMORROW, choice: 'tomorrow' }),
    Object.freeze({ type: 'quick_reply', index: 2, label: BUTTON_DONT_CALL_ME, choice: 'stop' }),
  ]) as readonly WhatsappTemplateButtonSpec[],
  samples: Object.freeze(['Priya', 'Sales Development Representative']) as readonly [string, string],
  envName: 'WHATSAPP_TEMPLATE_WARM_TAP',
  approved: false,
}) as WhatsappTemplateSpec;

/** Any template by key, in the shared shape. */
export function templateSpec(key: WhatsappTemplateKey): WhatsappTemplateSpec {
  switch (key) {
    case 'warm':
    case 'cold':
      return CHRISTY_SPECS[key];
    case 'lexy_invite':
      return LEXY_INVITE;
    case 'lexy_reminder':
      return LEXY_REMINDER;
    case 'warm_tap':
      return WARM_TAP;
  }
}

/** Any template's body with its parameters filled, as the candidate reads it. */
export function renderTemplateBodyFor(key: WhatsappTemplateKey, firstName: unknown, jobTitle: unknown): string {
  const [name, title] = templateParameters(firstName, jobTitle);
  return templateSpec(key).body.replace('{{1}}', () => name).replace('{{2}}', () => title);
}

/** Any template's body with the title filled and the name left as `{name}`: what the model may see (m9). */
export function templateBodyForModelFor(key: WhatsappTemplateKey, jobTitle: unknown): string {
  const [, title] = templateParameters('', jobTitle);
  return templateSpec(key).body.replace('{{1}}', NAME_PLACEHOLDER).replace('{{2}}', () => title);
}

// Lexy's fixed replies. Inside the 24-hour window only (free text).

/** not yet confirmed: the link message, written by code (the model never writes a link; design 4.5). */
export const LEXY_LINK_LINE_1 = 'You can pick a time for your interview here:';
/** not yet confirmed: second line of the link message (fact from r1-book-copy.ts). */
export const LEXY_LINK_LINE_2 = 'Please use the email address and mobile number from your application.';
/** not yet confirmed: sent once when a booking is found and the window is open. */
export const LEXY_REPLY_BOOKED =
  'Thank you, your interview is booked. The calendar invite with the Google Meet link goes to the email address on your application. To move or cancel it, use the link in that invite.';
/** not yet confirmed: a typed "yes" (or a link request) from someone already booked. */
export const LEXY_REPLY_BOOKED_INFO =
  "You're all set, your interview is already booked. The Google Meet link is in the calendar invite sent to the email address on your application. If you can't find it, please check spam or junk.";
/** not yet confirmed: someone already booked says they do not want the interview (fact 8 of LEXY_FACTS). */
export const LEXY_REPLY_CANCEL_HOW =
  'To move, cancel or withdraw, please use the personal link in your calendar invite. It works until the interview ends.';
/** not yet confirmed: after "Not interested" was tapped. */
export const LEXY_REPLY_NOT_INTERESTED = "Thanks for letting me know. I won't message you about this interview again.";
/**
 * not yet confirmed (design 4.7 PROPOSED; wording F9 of the M052 fix round): any chat failure on a Lexy
 * thread. Her first message has a "Pick a time" button, not a link (review minor 5).
 */
export const LEXY_REPLY_FALLBACK =
  "Sorry, I couldn't answer that just now. You can pick a time whenever you like with the Pick a time button in my first message.";
/**
 * not yet confirmed: asked whether she is a bot, an AI or a person, and the model's words did not say so.
 * Legal approved that the bots say yes when asked (owner 2026-12-16 ~23:55 IST); fact 1 of LEXY_FACTS.
 */
export const LEXY_REPLY_AI_DISCLOSURE = "Yes, I'm Lexy, Interview Kickstart's AI interviewer. Our hiring team can see this chat.";

/** not yet confirmed: a STOP phrase inside a longer message on a Lexy thread, or the model proposed `stop`. */
export const LEXY_CONFIRM_STOP: WhatsappConfirmation = Object.freeze({
  body: 'Do you want us to stop all calls and messages to this number? To keep your interview invite, tap Keep the invite.',
  buttons: Object.freeze([
    Object.freeze({ label: BUTTON_STOP_ALL_MESSAGES, choice: 'stop' }),
    Object.freeze({ label: BUTTON_KEEP_THE_INVITE, choice: 'keep' }),
  ]) as readonly [WhatsappButton, WhatsappButton],
}) as WhatsappConfirmation;

/** not yet confirmed: a typed whole-message "no", or the model proposed `no` (the F6 rule: only a tap acts). */
export const LEXY_CONFIRM_NO: WhatsappConfirmation = Object.freeze({
  body: 'Just to check: are you not interested in this interview? Please tap a button.',
  buttons: Object.freeze([
    Object.freeze({ label: BUTTON_NOT_INTERESTED, choice: 'no' }),
    Object.freeze({ label: BUTTON_KEEP_THE_INVITE, choice: 'keep' }),
  ]) as readonly [WhatsappButton, WhatsappButton],
}) as WhatsappConfirmation;

/**
 * Lexy's reply codes as stored in `whatsapp_messages.reply_code`. Christy's codes `stop` and `media`
 * are shared (REPLY_STOP, REPLY_MEDIA); `chat` carries the model's checked words as for Christy.
 */
export const LEXY_REPLY_CODES = Object.freeze([
  'lexy_link',
  'lexy_booked',
  'lexy_booked_info',
  'lexy_not_interested',
  'lexy_fallback',
  /** The owner's approved "I don't have that detail" line (REPLY_NO_DETAIL); the name the 0222 SQL queues. */
  'lexy_unknown',
  'lexy_confirm_stop',
  'lexy_confirm_no',
  /** M052 fix F7: booked, then "Not interested" tapped: how to move or cancel (LEXY_REPLY_CANCEL_HOW). */
  'lexy_cancel_how',
  /** Simulation round S2 (0222 p_fixed_code): the second and third no-detail lines. */
  'lexy_unknown_2',
  'lexy_unknown_3',
] as const);
export type LexyReplyCode = (typeof LEXY_REPLY_CODES)[number];

export function isLexyReplyCode(code: unknown): code is LexyReplyCode {
  return typeof code === 'string' && (LEXY_REPLY_CODES as readonly string[]).includes(code);
}

/**
 * The booking page URL is usable only as `https://<host>/book`, with no user, query or fragment.
 * Returns the canonical URL, or null (the sender then fails the row `no_book_link`).
 */
export function lexyBookUrl(value: unknown): string | null {
  if (typeof value !== 'string' || value.length > 300) return null;
  let u: URL;
  try {
    u = new URL(value.trim());
  } catch {
    return null;
  }
  if (u.protocol !== 'https:' || u.username !== '' || u.password !== '' || u.search !== '' || u.hash !== '') return null;
  if (u.pathname.replace(/\/+$/, '') !== LEXY_BOOK_PATH) return null;
  return `${u.origin}${LEXY_BOOK_PATH}`;
}

/** What a Lexy reply code sends. Same shape as render.ts `OutgoingReply`. */
export type LexyOutgoing =
  | { kind: 'text'; body: string }
  | { kind: 'buttons'; body: string; buttons: readonly WhatsappButton[] };

/**
 * The words of a Lexy reply code. `bookUrl` is needed only for `lexy_link` (null there when the URL is
 * not usable). Null for a code that is not Lexy's: the caller fails the row rather than send anything else.
 */
export function lexyReply(code: unknown, ctx: { bookUrl?: string | null } = {}): LexyOutgoing | null {
  if (!isLexyReplyCode(code)) return null;
  switch (code) {
    case 'lexy_link': {
      const url = lexyBookUrl(ctx.bookUrl);
      return url === null ? null : { kind: 'text', body: `${LEXY_LINK_LINE_1} ${url}\n${LEXY_LINK_LINE_2}` };
    }
    case 'lexy_booked':
      return { kind: 'text', body: LEXY_REPLY_BOOKED };
    case 'lexy_booked_info':
      return { kind: 'text', body: LEXY_REPLY_BOOKED_INFO };
    case 'lexy_not_interested':
      return { kind: 'text', body: LEXY_REPLY_NOT_INTERESTED };
    case 'lexy_cancel_how':
      return { kind: 'text', body: LEXY_REPLY_CANCEL_HOW };
    case 'lexy_unknown_2':
      return { kind: 'text', body: REPLY_NO_DETAIL_V2 };
    case 'lexy_unknown_3':
      return { kind: 'text', body: REPLY_NO_DETAIL_V3 };
    case 'lexy_fallback':
      return { kind: 'text', body: LEXY_REPLY_FALLBACK };
    case 'lexy_unknown':
      // Never with a handoff contact: there is none (owner, 2026-12-17 "No one").
      return { kind: 'text', body: REPLY_NO_DETAIL };
    case 'lexy_confirm_stop':
      return { kind: 'buttons', body: LEXY_CONFIRM_STOP.body, buttons: LEXY_CONFIRM_STOP.buttons };
    case 'lexy_confirm_no':
      return { kind: 'buttons', body: LEXY_CONFIRM_NO.body, buttons: LEXY_CONFIRM_NO.buttons };
  }
}

/**
 * Everything Lexy may say about the interview and booking, each from candidate-facing copy already in
 * the repo (design 4.5; sources in the comments). Anything else is answered only from the job
 * description or an approved answer staff added in HIKU; otherwise the approved "no detail" line.
 */
export const LEXY_FACTS: readonly string[] = Object.freeze([
  // r1-book-copy.ts:55; invite-copy.ts:48, 56
  "You are Lexy, Interview Kickstart's AI interviewer, not a person. You run the interview yourself over Google Meet.",
  // r1-book-copy.ts:55-56; the owner's invite text
  'The next step is a first-round online interview on Google Meet.',
  // The owner's invite text ("this is Lexy, from Interview Kickstart"; short round, job-06): the employer.
  'The role is at Interview Kickstart.',
  // r1-book-copy.ts:65
  'The candidate picks a time on the booking page. The times shown are in India Standard Time (IST).',
  // r1-book-copy.ts:58-64; match.ts:5-22
  'The booking page finds the application by the email address and the mobile number on the application.',
  // r1-book-copy.ts:56-57, 128-130
  'After booking, a calendar invite with the Google Meet link goes to the email address on the application. If it does not arrive, check spam or junk.',
  // invite-copy.ts:51-53
  'To join: open the Meet link in the calendar invite at the booked time, on a laptop, or on a phone with Chrome. No Google account is needed. Allow the microphone and join from a quiet place.',
  // invite-copy.ts:57; the owner's invite text
  'The interview is recorded so the hiring team can review it.',
  // The owner's rule of 2026-12-04 (Lexy pauses when the camera is off or the mic is muted); simulation round S9.
  'Camera and microphone need to be on during the interview.',
  // invite-copy.ts:59-61; r1-book-copy.ts:131, 136
  'To move, cancel or withdraw, use the personal link in the calendar invite. It works until the interview ends.',
  // r1-book-copy.ts:121
  'If no times are free, check the booking page again later.',
  // r1-book-copy.ts:73
  'Booking is for people located in India.',
  // r1-book-copy.ts:133-136
  'One interview can be booked at a time.',
  // r1-book-copy.ts:152-154
  // Polish round P4 (L03, "which email did I use?").
  'If the booking page cannot find the application, check the email address and mobile number used when applying. For privacy, never show or guess an email address here. You cannot see or check which email address or mobile number they used (privacy). Suggest trying the other email addresses and the mobile number they use for job applications.',
  // Polish round P2 (B02, "do I need to do both?").
  "Christy's phone screening and this interview with Lexy are two separate steps of the same hiring process.",
  // M052 (coordinator, from the owner's rule that TAs also source people on job sites): the one true fact.
  "The candidate's mobile number is on their application record with Interview Kickstart. Never say how the number or the profile was found or shared. If they do not want these messages, they can tell you to stop.",
]);

/** Every Lexy text a candidate can read, for tests and for the owner's review. */
export const LEXY_CANDIDATE_TEXTS: readonly string[] = Object.freeze([
  LEXY_INVITE_TEMPLATE_BODY,
  LEXY_REMINDER_TEMPLATE_BODY,
  BUTTON_PICK_A_TIME,
  BUTTON_STOP_ALL_MESSAGES,
  BUTTON_KEEP_THE_INVITE,
  LEXY_LINK_LINE_1,
  LEXY_LINK_LINE_2,
  LEXY_REPLY_BOOKED,
  LEXY_REPLY_BOOKED_INFO,
  LEXY_REPLY_NOT_INTERESTED,
  LEXY_REPLY_CANCEL_HOW,
  LEXY_REPLY_FALLBACK,
  LEXY_REPLY_AI_DISCLOSURE,
  LEXY_CONFIRM_STOP.body,
  LEXY_CONFIRM_NO.body,
  REPLY_NO_DETAIL,
  REPLY_NO_DETAIL_V2,
  REPLY_NO_DETAIL_V3,
  ...NO_DETAIL_VARIANTS_HINGLISH,
  ...NO_DETAIL_VARIANTS_HINDI,
]);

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
  REPLY_ALREADY_TOMORROW,
  REPLY_NO_DETAIL_V2,
  REPLY_NO_DETAIL_V3,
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
  ...TAP_CANDIDATE_TEXTS,
  ...BOOK_CANDIDATE_TEXTS,
  // Simulation 2026-12-22 fixes (not yet confirmed).
  REPLY_CHAT_LIMIT,
  REPLY_CHAT_LIMIT_HINGLISH,
  REPLY_CHAT_LIMIT_HINDI,
  REPLY_CHAT_LIMIT_CALL,
  REPLY_CHAT_LIMIT_CALL_HINGLISH,
  REPLY_CHAT_LIMIT_CALL_HINDI,
  REPLY_CHAT_LIMIT_ASK,
  REPLY_CHAT_LIMIT_ASK_HINGLISH,
  REPLY_CHAT_LIMIT_ASK_HINDI,
  REPLY_CALL_SOON_HINGLISH,
  REPLY_CALL_SOON_HINDI,
  REPLY_TAP_JUST_WORDS,
  REPLY_TAP_JUST_WORDS_HINGLISH,
  REPLY_TAP_JUST_WORDS_HINDI,
]);

// ---------------------------------------------------------------------------------------------
// M057 Bot knowledge: the official website line. Code writes it after the model's checked words (the
// model never types an address); the address is the one an admin set in the Bot knowledge settings.
// Not in ALL_CANDIDATE_TEXTS: it carries a web address by design.
// ---------------------------------------------------------------------------------------------

/** not yet confirmed (M057): the official website line, in the candidate's language. */
export function websiteLine(language: ChatLanguage, url: string): string {
  if (language === 'hinglish') return `Hamari official website hai: ${url}`;
  if (language === 'hi') return `हमारी आधिकारिक वेबसाइट: ${url}`;
  return `Our official website is ${url}`;
}

/**
 * not yet confirmed (M057 fix round, review B2): pay asked again right after the pay line went and the model
 * gave no words of its own: a short pointer instead of the line a second time.
 */
export function payPointerText(language: ChatLanguage): string {
  // Quality round: the line may have gone a few messages back (the pointer goes for any later pay question).
  if (language === 'hinglish') return 'Pay ki jo details mere paas hain, woh upar wale message mein hain.';
  if (language === 'hi') return '\u0935\u0947\u0924\u0928 \u0915\u0940 \u091c\u094b \u091c\u093e\u0928\u0915\u093e\u0930\u0940 \u092e\u0947\u0930\u0947 \u092a\u093e\u0938 \u0939\u0948, \u0935\u0939 \u090a\u092a\u0930 \u0935\u093e\u0932\u0947 \u0938\u0902\u0926\u0947\u0936 \u092e\u0947\u0902 \u0939\u0948\u0964';
  return 'The pay details I have are in my message above.';
}

/**
 * confirmed 2026-12-27 (M057 quality round, simulation problem 1): on a turn with Bot knowledge, the model's answer is
 * word for word her previous message (one item answers two questions: "How long is the call?", then "What will
 * you ask on it?"). It goes again after this lead, never swapped for a "no answer" line.
 */
export function asSaidText(language: ChatLanguage): string {
  if (language === 'hinglish') return 'Jaisa maine bataya:';
  if (language === 'hi') return '\u091c\u0948\u0938\u093e \u092e\u0948\u0902\u0928\u0947 \u092c\u0924\u093e\u092f\u093e:';
  return 'As I mentioned:';
}
/** An answer that goes again, after the lead. S49: no second lead when the model copied one from her last message. */
export function saidAgain(text: string, language: ChatLanguage): string {
  const led = (['en', 'hinglish', 'hi'] as const).some((l) => text.trimStart().toLowerCase().startsWith(asSaidText(l).toLowerCase()));
  return (led ? text : `${asSaidText(language)} ${text}`).slice(0, 1000);
}

/**
 * not yet confirmed (M057 quality round, simulation problem 4): sent by code with the website line when a Lexy
 * candidate asks whether the link or the company is genuine. The booking page is on HIKU's address, not the
 * company website's, and a careful candidate notices.
 */
export function bookingDomainLine(language: ChatLanguage): string {
  if (language === 'hinglish') return 'Booking page HIKU par chalta hai, jo Interview Kickstart ka hiring platform hai, isliye uska address company website se alag hai.';
  if (language === 'hi') return '\u092c\u0941\u0915\u093f\u0902\u0917 \u092a\u0947\u091c HIKU \u092a\u0930 \u091a\u0932\u0924\u093e \u0939\u0948, \u091c\u094b Interview Kickstart \u0915\u093e \u0939\u093e\u092f\u0930\u093f\u0902\u0917 \u092a\u094d\u0932\u0947\u091f\u092b\u093c\u0949\u0930\u094d\u092e \u0939\u0948, \u0907\u0938\u0932\u093f\u090f \u0909\u0938\u0915\u093e \u092a\u0924\u093e \u0915\u0902\u092a\u0928\u0940 \u0915\u0940 \u0935\u0947\u092c\u0938\u093e\u0907\u091f \u0938\u0947 \u0905\u0932\u0917 \u0939\u0948\u0964';
  return 'The booking page runs on HIKU, the hiring platform Interview Kickstart uses, so its address is different from the company website.';
}

/**
 * not yet confirmed (M057 quality round, simulation problem 4): the website line went in answer to a message
 * that also asked for a phone number; the model's sentence refusing both is replaced by this one.
 */
export function noNumberLine(language: ChatLanguage): string {
  if (language === 'hinglish') return 'Phone number main yahan share nahi kar sakti.';
  if (language === 'hi') return '\u092e\u0948\u0902 \u092f\u0939\u093e\u0901 \u092b\u093c\u094b\u0928 \u0928\u0902\u092c\u0930 \u0936\u0947\u092f\u0930 \u0928\u0939\u0940\u0902 \u0915\u0930 \u0938\u0915\u0924\u0940\u0964';
  return "I can't share phone numbers here.";
}
