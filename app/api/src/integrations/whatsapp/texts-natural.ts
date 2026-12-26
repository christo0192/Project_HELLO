/**
 * whatsapp/texts-natural.ts: every new fixed text of M066 "Natural chat", in one place (ruling N22).
 *
 * EVERY TEXT HERE IS confirmed 2026-12-26 by the owner, word for word: a changed word needs a new yes. The ids (T1, T2,
 * ...) are the ones of the table he gets. English only: the unconfirmed Hinglish is in texts-natural-draft.ts; no dashes, no curly quotes, no emoji.
 *
 * When a text goes (all of them only while the switch is on for the row, see render.ts `voice`):
 *   T1   nothing could be answered, or the model failed (Christy after the first message, and Lexy)
 *   T1b  the same on a cold question they have not answered: the call is asked again with its buttons
 *   T2   "yes" or "ok" that does not answer a question we just asked: the call is asked before anything happens
 *   T6   "no" to "anything else?"
 *   T7   "no" (or "interested") to "Are you not interested in this role?"
 *   T8   anything about a call after the screening call is done
 *   T9   a message on a number with several open applications (the numbered titles follow)
 *   T10, T11, T12  a voice note, a file, anything else that cannot be read
 *   T16  "ok" or "yes" to our notice that we will call
 *   T17  "no" to a time or to "now"; the second sentence only while a call is due
 *   T18  "yes" on an application that can no longer be called
 *   T19  "call me" after a missed or late call: the call is offered with its button
 */

/** confirmed 2026-12-26 (T1). Replaces "I can only read the buttons here", which is not true. */
export const NATURAL_FALLBACK = "Sorry, I didn't get that. Could you say it in another way?";
/** confirmed 2026-12-26 (T1b), with Yes, call me / Not interested. */
export const NATURAL_FALLBACK_COLD = "Sorry, I didn't get that. Shall I call you about this role?";
/** confirmed 2026-12-26 (T2), with Yes, call me / Not interested. */
export const NATURAL_ASK_CALL = 'Shall I call you about this role?';
/** confirmed 2026-12-26 (T6). */
export const NATURAL_BYE = 'Okay. You can message me here any time.';
/** confirmed 2026-12-26 (T7). */
export const NATURAL_STILL = 'Thanks for telling me. Nothing has changed with your application.';
/** confirmed 2026-12-26 (T8). */
export const NATURAL_CALL_DONE = "Your screening call is already done, thank you. I don't have any news on the next step.";
/** confirmed 2026-12-26 (T9). The database writes the finished text (0260 `whatsapp_natural_ask_role`); same words. */
export const NATURAL_WHICH_ROLE = 'You have more than one application with us. Which one is this about?';
/** confirmed 2026-12-26 (T10). */
export const NATURAL_VOICE_NOTE = "Sorry, I can't listen to voice notes here. Could you type it, please?";
/** confirmed 2026-12-26 (T11). */
export const NATURAL_FILE = "I can't open files in this chat. If there is something you want me to know, please type it.";
/** confirmed 2026-12-26 (T12). */
export const NATURAL_UNREADABLE = "Sorry, I can't open that here. Could you type it as a new message, please?";
/** confirmed 2026-12-26 (T16). */
export const NATURAL_ACK = "Great. I'll call you within calling hours, 9 AM to 9 PM.";
/** confirmed 2026-12-26 (T17), no call due. */
export const NATURAL_WHEN = 'No problem. Send me a time that suits you, for example: tomorrow 11 am.';
/** confirmed 2026-12-26 (T17), a call is due. */
export const NATURAL_WHEN_CALL = `${NATURAL_WHEN} Otherwise I'll call you within calling hours.`;
/** confirmed 2026-12-26 (T18). */
export const NATURAL_NO_CALL = "Sorry, I can't call you about this role now.";
/** confirmed 2026-12-26 (T19), with Call me now. */
export const NATURAL_ASK_NOW = 'Shall I call you now?';

/** Every new text, for the owner's table and the text tests (W21). */
export const NATURAL_CANDIDATE_TEXTS: readonly string[] = Object.freeze([
  NATURAL_FALLBACK,
  NATURAL_FALLBACK_COLD,
  NATURAL_ASK_CALL,
  NATURAL_BYE,
  NATURAL_STILL,
  NATURAL_CALL_DONE,
  NATURAL_WHICH_ROLE,
  NATURAL_VOICE_NOTE,
  NATURAL_FILE,
  NATURAL_UNREADABLE,
  NATURAL_ACK,
  NATURAL_WHEN,
  NATURAL_WHEN_CALL,
  NATURAL_NO_CALL,
  NATURAL_ASK_NOW,
]);

/** The plain-text codes of 0260 and their words. The codes with buttons are in render.ts. */
export const NATURAL_TEXT_CODES: Readonly<Record<string, string>> = Object.freeze({
  nat_fb: NATURAL_FALLBACK,
  nat_bye: NATURAL_BYE,
  nat_still: NATURAL_STILL,
  nat_done: NATURAL_CALL_DONE,
  nat_voice: NATURAL_VOICE_NOTE,
  nat_file: NATURAL_FILE,
  nat_other: NATURAL_UNREADABLE,
  nat_ack: NATURAL_ACK,
  nat_when: NATURAL_WHEN,
  nat_when_call: NATURAL_WHEN_CALL,
  nat_none: NATURAL_NO_CALL,
});

/** Which words a stored code was sent with (0260 `whatsapp_messages.voice`); null = the words of its day. */
export type NaturalVoice = 'en' | 'hi';

export function naturalVoiceOf(v: unknown): NaturalVoice | null {
  return v === 'en' || v === 'hi' ? v : null;
}

/** The titles of a "which application" text: the lines "1. <title>" under the question, at most three. */
export function roleLines(text: string): { slot: 1 | 2 | 3; line: string }[] {
  const out: { slot: 1 | 2 | 3; line: string }[] = [];
  for (const raw of text.split('\n').slice(1)) {
    const slot = out.length + 1;
    if (slot > 3 || !raw.startsWith(`${slot}. `)) break;
    out.push({ slot: slot as 1 | 2 | 3, line: raw });
  }
  return out;
}

/** What the model is told after the screening call (state `call_done`). Never shown to a candidate. */
export const NATURAL_CALL_DONE_STATUS =
  'Your screening call with this candidate is done. You do not know the result, who decides or when. Never say you will call again. Never promise news or a contact.';

/** What the model is told while an open question of ours holds the call (state `call_held`). Never shown to a candidate. */
export const NATURAL_CALL_HELD_STATUS =
  'We asked the candidate a question with two buttons (are they not interested, or should we stop all calls) and they have not answered it. No call goes out until they do. Never say or hint that you will call. Answer what they ask, then ask them to tap one of the two buttons.';
