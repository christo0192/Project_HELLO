/**
 * The sentences of the review of release B that were read too early or as a time they are not (N103), each with what it
 * must mean on Saturday 26 December 2026, 14:00 IST. The rule: a call is never earlier than what they said.
 */
type Row = readonly [text: string, meaning: string];

/** B6: a range beside a reason why they cannot talk is no window: the call waits for its end, and we ask for a time. */
export const N103_BUSY_RANGE: readonly Row[] = [
  ['i am in a meeting from 3 to 4', 'ask hold 16:00'], ['in meeting 3-4', 'ask hold 16:00'], ['meeting hai 3 se 4', 'ask hold 16:00'],
  ['i have a class from 5 to 6', 'ask hold 18:00'], ['class from 5 to 6', 'ask hold 18:00'], ['class hai 5 se 6', 'ask hold 18:00'],
  ['busy from 4 to 6', 'ask hold 18:00'], ['busy between 3 and 5', 'ask hold 17:00'], ['travelling from 4 to 6', 'ask hold 18:00'],
  ['i will be driving from 5 to 6 pm', 'ask hold 18:00'], ['at work from 10 to 6', 'ask hold 18:00'], ['i am at work from 3 to 8', 'ask hold 20:00'],
  ['i work from 9 to 6', 'ask hold 18:00'], ['mera office 10 se 7 hai', 'ask hold 19:00'], ['in a meeting from 3:10 to 3:50', 'ask hold 16:00'],
  ['i will be busy from 3 to 4 then free', 'ask hold 16:00'], ['exam aaj 3 se 4', 'ask hold 16:00'], ['office from 10 am to 10 pm', 'ask hold 21:00'],
  // over already, or another day: only the question
  ['i was in a meeting from 10 to 11', 'none'], ['in a meeting from 10 to 11', 'ask'], ['exam tomorrow from 10 to 1', 'ask'],
  // they name a time for the call: that is the window
  ['in a meeting now, call me from 5 to 6', 'win d0 17:00-18:00'], ['office mein hoon, 5 se 6 call karo', 'win d0 17:00-18:00'],
  ['call me between 4 and 6', 'win d0 16:00-18:00'], ['free from 4 to 6', 'win d0 16:00-18:00'],
  // about the job
  ['office timing 10 to 7', 'none'], ['is the office 10 to 7?', 'none'], ['my shift is from 3 to 11', 'none'], ['work timings 9 to 6', 'none'],
];

/** B8: a length of time is never shorter than said. */
export const N103_LENGTHS: readonly Row[] = [
  ['call me after one and a half hours', 'after d0 15:30'], ['call me after 1.5 hours', 'after d0 15:30'], ['call me in 1 and half hour', 'after d0 15:30'],
  ['call me in an hour and a half', 'after d0 15:30'], ['after an hour and half', 'after d0 15:30'], ['after 1 hour and a half', 'after d0 15:30'],
  ['after 1 half hour', 'after d0 15:30'], ['call me after 2.5 hrs', 'after d0 16:30'], ['two and a half hours baad', 'after d0 16:30'],
  ['call me in 2 hours 30 minutes', 'after d0 16:30'], ['call in 1 hour 45 min', 'after d0 15:45'], ['1 hour 30 min baad', 'after d0 15:30'],
  ['ek ghanta 30 min baad', 'after d0 15:30'], ['after 1 hour and 30 minutes', 'after d0 15:30'], ['after 1.30 hours', 'after d0 15:30'],
  ['after one hour and thirty minutes', 'after d0 15:30'], ['paune do ghante baad', 'after d0 15:45'], ['after 0.5 hour', 'after d0 14:30'], ['saadhe teen ghante baad', 'after d0 17:30'], ['3.5 ghante baad call karna', 'after d0 17:30'],
  ['dedh ghante baad call karna', 'after d0 15:30'], ['after half an hour', 'after d0 14:30'], ['after 1 hour', 'after d0 15:00'],
  ['in half an hour or so', 'ask hold 14:30'], ['after an hour or two', 'ask hold 15:00'], ['after 45 mins to an hour', 'ask hold 15:00'],
  ['after 3 hours or maybe 4 hours', 'ask hold 18:00'],
];

/** B8: about the job, an address or an age: no wish about a call. */
export const N103_NOT_A_CALL: readonly string[] = [
  'i can work till 8', 'i can work till 8 in the evening', 'i can work till 9 at night', 'main 8 baje tak kaam kar sakta hu', '8 baje tak kaam kar sakti hoon',
  'i am available for work from 10 to 7', 'available to work after 6', 'can i work after 5 pm only', 'i can do work till 7', 'i cant work after 6',
  'ready to work till 8', 'office kitne baje tak hai', 'kitne baje tak office hai', 'flat no 7 after the temple', 'house number 12 after the metro station',
  'I reached office after 9 today', 'i came home after 9', 'i will be 21 after 2 days', 'i am 22 after march', 'class 10 to 12 passed',
];

/** ... and beside such a word a wish about a call still counts. */
export const N103_STILL_A_CALL: readonly Row[] = [
  ['i work till 8', 'after d0 20:00'], ['i will be at work till 8 pm', 'after d0 20:00'], ['i am at work, call after 6', 'after d0 18:00'],
  ['call me after work at 7', 'after d0 19:00'], ['i can work till 8, call me after 8', 'ask hold 20:00'], ['house no 7, call after 6', 'ask hold 18:00'],
  ['i reached home, call after 6', 'ask hold 18:00'], ['7 ke baad hi baat ho payegi', 'ask hold 19:00'], ['I get home around 7, ring me after that', 'ask'],
  ['after 6 or 7', 'ask hold 18:00'], ['in class till 3, after that ok', 'ask hold 15:00'],
  ['i am 25 and free after 6', 'ask hold 18:00'], ['i am available for work, call after 6', 'after d0 18:00'], ['5 baje tak office hota hai', 'ask hold 17:00'], ['my college is till 4 pm daily', 'ask hold 16:00'],
];
