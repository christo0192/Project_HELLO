/**
 * The approved wording (2026-12-27) of every fixed text 0261 can send, copied letter by letter from the approved list;
 * the examples in it (6 PM today, Sat 26 Dec, Wed 4 Nov) are part of the copy. A text in the code that differs is
 * changed to this, never the other way round. The Hinglish of the older texts belongs to release C.
 */
export const APPROVED_TIMES: Readonly<Record<'T3' | 'T4' | 'T4b' | 'T5' | 'T5 cold', { code: string; en: string; hi: string }>> = {
  T3: { code: 'bkopt_20261226_01800',
    en: "Which time suits you? Tap one and I'll call you then.",
    hi: "Kaunsa time aapko theek rahega? Ek time tap kijiye, main tab call karungi." },
  T4: { code: 'bkopth_01800_20261226_01800',
    en: "Okay, not before 6 PM today. Which time suits you?",
    hi: "Theek hai, aaj 6 PM se pehle nahi. Kaunsa time aapko theek rahega?" },
  T4b: { code: 'bkoptm_01700_20261226_01900',
    en: "Your call is booked for Sat 26 Dec at 5 PM. To move it, tap a new time.",
    hi: "Aapki call Sat 26 Dec ko 5 PM par booked hai. Time badalna ho to naya time tap kijiye." },
  T5: { code: 'nat_soft',
    en: "No problem. I'll still call you within calling hours, or you can pick a time.",
    hi: "Koi baat nahi. Main aapko calling hours mein call karungi, ya aap ek time chun sakte hain." },
  'T5 cold': { code: 'nat_soft_cold',
    en: "No problem. Tap a button whenever you decide.",
    hi: "Koi baat nahi. Jab aap decide kar lein, tab ek button tap kijiye." },
};

/** [the number in the approved list, a code with the example of the list, the English text]. */
export const APPROVED_OLDER: ReadonlyArray<readonly [number: string, code: string, text: string]> = [
  ['H14', 'nat_ack', "Great. I'll call you within calling hours, 9 AM to 9 PM."],
  ['H15', 'nat_when', "No problem. Send me a time that suits you, for example: tomorrow 11 am."],
  ['H16', 'nat_when_call', "No problem. Send me a time that suits you, for example: tomorrow 11 am. Otherwise I'll call you within calling hours."],
  ['H8', 'nat_bye', "Okay. You can message me here any time."],
  ['H9', 'nat_still', "Thanks for telling me. Nothing has changed with your application."],
  ['H17', 'nat_none', "Sorry, I can't call you about this role now."],
  ['H10', 'nat_done', "Your screening call is already done, thank you. I don't have any news on the next step."],
  ['H6', 'nat_call', "Shall I call you about this role?"],
  ['H7', 'nat_now', "Shall I call you now?"],
  ['H5', 'nat_fb_b', "Sorry, I didn't get that. Shall I call you about this role?"],
  ['H11', 'nat_voice', "Sorry, I can't listen to voice notes here. Could you type it, please?"],
  ['H12', 'nat_file', "I can't open files in this chat. If there is something you want me to know, please type it."],
  ['H13', 'nat_other', "Sorry, I can't open that here. Could you type it as a new message, please?"],
  ['H39', 'bkask_202611041530', "Shall I call you on Wed 4 Nov at 3:30 PM? Please tap Yes, call then, or Other times to pick another time."],
  ['H40', 'bkok_202611041530', "Done. I'll call you on Wed 4 Nov, around 3:30 PM. To move it, tap Change time."],
  ['H41', 'bkmoved_202611041530', "Done. I've moved your call to Wed 4 Nov, around 3:30 PM. To move it again, tap Change time."],
  ['H42', 'bkhave_202611041530', "Your call is booked for Wed 4 Nov, around 3:30 PM. To move it, tap Change time."],
  ['H43', 'bktaken_202611041530', "You already have a call booked for Wed 4 Nov, around 3:30 PM. I can't change it here. Our hiring team will see your message."],
  ['H44', 'bklist_20261226_00000001', "Which time suits you? Tap See times to pick one, or type a time, for example: tomorrow 11 am."],
  ['H45', 'bklistx_20261226_00000001', "Sorry, I can't book that time. Tap See times to pick another time."],
  ['H46', 'bklistg_20261226_00000001', "Sorry, that time is no longer free. Tap See times to pick another time."],
  ['H47', 'bklisth_20261226_00000001', "I can call only between 9 AM and 9 PM. Tap See times to pick a time."],
  ['H48', 'bklistf_20261226_00000001', "I can book a call only for today or the next 3 days. Tap See times to pick a time."],
  ['H38', 'bkcancelled', "Done, I've cancelled that time. I'll call you tomorrow instead, between 9 AM and 9 PM. To pick a time yourself, tap Other times."],
  ['H37', 'bknone', "Sorry, I can't book a call time for you right now. Our hiring team will see your message."],
  ['H29', 'tap_calling', "Calling you now. Your phone should ring within a couple of minutes."],
  ['H30', 'tap_soon', "Thank you. I can't call you this minute, but I'll call you as soon as I can, between 9 AM and 9 PM."],
  ['H31', 'tap_out_of_hours', "Thank you. I can call only between 9 AM and 9 PM. I'll call you after 9 AM."],
  ['H32', 'tap_tomorrow', "Thank you. I can't call you again today, so I'll call you tomorrow between 9 AM and 9 PM."],
  ['H33', 'tap_booked', "You already have a call booked with me. I'll call you then."],
  ['H34', 'tap_closed', "Sorry, I can't call you about this role now. Our hiring team will see your message."],
  ['H35', 'tap_missed', "Sorry I missed you. Tap Call me now when you're free and I'll call you again."],
  ['H36', 'tap_lapsed', "Sorry, I couldn't call you just now. Tap Call me now when you're free and I'll try again."],
  ['H28', 'stop', "Understood. You won't get any more calls or messages from us."],
  ['H27', 'not_interested', "Thanks for letting me know. We won't call you about this role."],
  ['H25', 'tomorrow', "No problem. I'll call you tomorrow instead."],
  ['H26', 'no_more_deferrals', "I can't move the call again. Our hiring team will see your message."],
  ['H22', 'yes_in_hours', "Thank you. I'll call you shortly."],
  ['H23', 'yes_soon', "Thank you. I'll call you soon."],
  ['H24', 'yes_out_of_hours', "Thank you. I'll call you when our calling hours open at 9 AM."],
  ['H18', 'confirm_no', "Just to check: are you not interested in this role? Please tap a button."],
  ['H19', 'confirm_yes', "Just to check: shall I call you about this role? Please tap a button."],
  ['H20', 'confirm_tomorrow', "Shall I call you tomorrow instead? Please tap a button."],
  ['H21', 'confirm_stop', "Do you want us to stop all calls and messages to this number? If you only want a different time, tap Call me later."],
];

/** H49: the database writes this one itself, the numbered titles follow. */
export const APPROVED_WHICH_ROLE = "You have more than one application with us. Which one is this about?";
