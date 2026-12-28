/**
 * The sentences of the check of the fixes of release B (N112), each with what it must mean on Saturday 26 December 2026,
 * 14:00 IST. The rule stays: a call is never earlier than what they said.
 */
type Row = readonly [text: string, meaning: string];

/** F3: why they are busy, then the time they want: that is the window, not the time they are busy. */
export const N112_WISH_BESIDE_BUSY: readonly Row[] = [
  ['busy now, 5 to 6 is good', 'win d0 17:00-18:00'], ['i am in office, 6 to 7 pm', 'win d0 18:00-19:00'], ['driving now, 4 to 5 ok', 'win d0 16:00-17:00'],
  ['in office, 6 to 7 works', 'win d0 18:00-19:00'], ['busy now 5 to 6 is fine', 'win d0 17:00-18:00'], ['in a meeting now 5 to 6 please', 'win d0 17:00-18:00'],
  ['office mein hoon, 5 se 6 theek hai', 'win d0 17:00-18:00'], ['office mein hoon, 5 se 6', 'win d0 17:00-18:00'], ['class hai, 5 se 6', 'win d0 17:00-18:00'],
];

/** F3: ... and without the comma or such a word it is why they cannot talk, as before. */
export const N112_STILL_BUSY: readonly Row[] = [
  ['i am in a meeting from 3 to 4', 'ask hold 16:00'], ['busy from 4 to 6', 'ask hold 18:00'], ['i am in office 6 to 7 pm', 'ask hold 19:00'],
  ['sorry, i am in a meeting from 3 to 4', 'ask hold 16:00'], ['i have a class from 5 to 6, sorry', 'ask hold 18:00'], ['in a meeting, from 3 to 4', 'ask hold 16:00'],
  // over already: only the question
  ['in a meeting from 10 to 11', 'ask'],
];

/** F4: with a colon before "hours", "hrs" or "baje" it is a time of day, not a length of time. */
export const N112_CLOCK_HOURS: readonly Row[] = [
  ['call after 17:00 hours', 'after d0 17:00'], ['after 18:00 hrs', 'after d0 18:00'], ['after 5:30 hrs', 'after d0 17:30'], ['call me after 17:30hrs', 'after d0 17:30'],
  ['after 5:30 baje', 'after d0 17:30'], ['between 17:00 hrs and 18:00 hrs', 'win d0 17:00-18:00'],
  // a length of time stays one
  ['call me in 1:30 hours', 'after d0 15:30'],
  ['after 1.30 hours', 'after d0 15:30'], ['call me after 2.5 hrs', 'after d0 16:30'], ['after 2 hours', 'after d0 16:00'],
];

/** N128: after "after", a clock of 0:30 to 3:59 with "hours" is a length of time; later hours, "baje" and two clocks stay times. */
export const N128_LENGTH_AFTER: readonly Row[] = [
  ['after 1:30 hours', 'after d0 15:30'], ['call me after 1:15 hrs', 'after d0 15:15'], ['after 2:00 hours', 'after d0 16:00'],
  ['after 0:30 hours', 'after d0 14:30'], ['after 01:30 hrs', 'after d0 15:30'], ['after 3:59 hours', 'after d0 18:00'],
  ['1:30 hours ke baad', 'after d0 15:30'], ['1:30 hours baad call karna', 'after d0 15:30'], ['call me 1:30 hrs later', 'after d0 15:30'],
  ['after 4:00 hours', 'after d0 16:00'], ['after 5:30 hrs', 'after d0 17:30'], ['after 17:00 hours', 'after d0 17:00'],
  ['17:00 hours ke baad', 'after d0 17:00'], ['5:30 hrs ke baad', 'after d0 17:30'],
  // another day is named: a clock time of that day, never a hold of a few hours from now
  ['after 3:30 hours tomorrow', 'after d1 15:30'], ['kal 3:30 hrs ke baad', 'after d1 15:30'], ['monday after 3:30 hours', 'after d2 15:30'],
  ['after 3:30 hours on 28 december', 'after d2 15:30'], ['after 1:30 hours today', 'ask hold 15:30'],
  ['after 3:30 baje', 'after d0 15:30'], ['between 3:00 hrs and 4:00 hrs', 'win d0 15:00-16:00'],
];

/** N131: the same words typed at 10:00: the clock time is the later of the two meanings, so that is the one. */
export const N131_LATER_OF_TWO: readonly Row[] = [
  ['after 3:00 hrs', 'after d0 15:00'], ['call me after 3:00 hours', 'after d0 15:00'], ['after 1:30 hours', 'after d0 13:30'], ['after 01:30 hrs', 'after d0 13:30'],
  ['3:00 hrs ke baad', 'after d0 15:00'], ['after 3:30 hours today', 'after d0 15:30'], ['after 3:59 hrs', 'after d0 16:00'],
  // no clock time, or plainly a length of time: as before
  ['after 0:30 hours', 'after d0 10:30'], ['call me 1:30 hrs later', 'after d0 11:30'], ['call me in 1:30 hours', 'after d0 11:30'], ['after 3 hours', 'after d0 13:00'],
  ['after 1.30 hours', 'after d0 11:30'], ['after 3:00 hrs tomorrow', 'after d1 15:00'], ['after 4:00 hours', 'after d0 16:00'],
];
/** ... and at 15:30 that clock time is over: the length of time is the later one. */
export const N131_CLOCK_IS_OVER: readonly Row[] = [
  ['after 3:00 hrs', 'after d0 18:30'], ['after 1:30 hours', 'after d0 17:00'], ['3:00 hrs ke baad', 'after d0 18:30'],
];
/** ... and in the evening three hours end after the calling hours: 3 PM of the next day is the later one. */
export const N131_EVENING: readonly (readonly [at: string, text: string, want: string])[] = [
  ['19:00', 'after 3:00 hrs', 'after d1 15:00'], ['22:00', 'after 3:00 hrs', 'after d1 15:00'], ['23:45', 'after 3:00 hrs', 'after d1 15:00'],
  ['19:00', 'call me after 3:30 hours', 'after d1 15:30'], ['22:00', '3:00 hrs ke baad', 'after d1 15:00'], ['20:00', 'after 1:30 hours', 'after d1 13:30'],
  ['18:00', 'after 3:00 hrs', 'after d1 15:00'],
  // the next day belongs to the time, not to what stands before it: "not now" still holds
  ['18:30', 'Not now, after 3:00 hrs', 'after d1 15:00'], ['18:30', 'abhi nahi, 3:00 hrs ke baad', 'after d1 15:00'],
  // still inside the calling hours, or plainly a length of time: as before
  ['17:30', 'after 3:00 hrs', 'after d0 20:30'], ['17:45', 'after 3:00 hrs', 'after d0 20:45'], ['19:00', 'after 1:30 hours', 'after d0 20:30'],
  ['22:00', 'after 3:00 hrs tomorrow', 'after d1 15:00'], ['00:30', 'after 3:00 hrs', 'after d0 15:00'], ['19:00', 'call me 1:30 hrs later', 'after d0 20:30'],
];

/** The approved second sentences of "I don't have that detail here." and "That one I don't know either." (T14, T15). */
export const N112_NO_DETAIL_OFFERS: readonly string[] = [
  'I can tell you more about the role.',
  'I can tell you more about the role or set a time for the call.',
  'You can ask me anything else about the role.',
  'You can ask me about the work or the location.',
  'You can ask me about the work.',
  'You can ask me about the location.',
  'Main role ke baare mein aur bata sakti hoon.',
  'Main role ke baare mein aur bata sakti hoon, ya call ka time set kar sakti hoon.',
  'Aap role ke baare mein kuch aur pooch sakte hain.',
  'Aap kaam ya location ke baare mein pooch sakte hain.',
  'Aap kaam ke baare mein pooch sakte hain.',
  'Aap location ke baare mein pooch sakte hain.',
];
