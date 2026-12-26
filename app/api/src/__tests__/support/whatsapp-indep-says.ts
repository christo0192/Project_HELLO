/** The exact words candidates must see (design section 4 with rulings N7, N10), typed here by hand from the papers. */
export const T1 = "Sorry, I didn't get that. Could you say it in another way?";
export const T1b = "Sorry, I didn't get that. Shall I call you about this role?";
export const T2 = 'Shall I call you about this role?';
export const T6 = 'Okay. You can message me here any time.';
export const T7 = 'Thanks for telling me. Nothing has changed with your application.';
export const T8 = "Your screening call is already done, thank you. I don't have any news on the next step.";
export const T9 = 'You have more than one application with us. Which one is this about?';
export const T10 = "Sorry, I can't listen to voice notes here. Could you type it, please?";
export const T11 = "I can't open files in this chat. If there is something you want me to know, please type it.";
export const T12 = "Sorry, I can't open that here. Could you type it as a new message, please?";
export const T16 = "Great. I'll call you within calling hours, 9 AM to 9 PM.";
export const T17 = 'No problem. Send me a time that suits you, for example: tomorrow 11 am.';
export const T17_CALL = `${T17} Otherwise I'll call you within calling hours.`;
export const T18 = "Sorry, I can't call you about this role now.";
export const T19 = 'Shall I call you now?';
// Texts of before (the owner's, unchanged by M066).
export const CALLING = 'Calling you now. Your phone should ring within a couple of minutes.';
export const OUT_OF_HOURS = "Thank you. I can call only between 9 AM and 9 PM. I'll call you after 9 AM.";
export const YES_IN_HOURS = "Thank you. I'll call you shortly.";
export const TOMORROW = "No problem. I'll call you tomorrow instead.";
export const NOT_INTERESTED = "Thanks for letting me know. We won't call you about this role.";
export const STOPPED = "Understood. You won't get any more calls or messages from us.";
export const LIST = 'Which time suits you? Tap See times to pick one, or type a time, for example: tomorrow 11 am.';
export const LIST_GONE = 'Sorry, that time is no longer free. Tap See times to pick another time.';
export const ASK = (day: string, time: string) => `Shall I call you on ${day} at ${time}? Please tap Yes, call then, or Other times to pick another time.`;
export const BOOKED = (day: string, time: string) => `Done. I'll call you on ${day}, around ${time}. To move it, tap Change time.`;
export const LEXY_LINK = `You can pick a time for your interview here:\nhttps://hiku.example.test/book\nPlease use the email address and mobile number from your application.`;
export const LEXY_NOT_INTERESTED = "Thanks for letting me know. I won't message you about this interview again.";
export const LEXY_CONFIRM_NO = 'Just to check: are you not interested in this interview? Please tap a button.';
export const LEXY_CONFIRM_STOP = 'Do you want us to stop all calls and messages to this number? To keep your interview invite, tap Keep the invite.';
/** Today's untrue line: with natural chat on nobody may ever see it. */
export const UNTRUE = 'I can only read the buttons';
