/**
 * Forty everyday phrases about a call time, written down with their meaning BEFORE the reader (natural-time.ts)
 * existed (M066 release B, brief point 1). None of them is one of the 133 probe phrases. Invented; the clock of the
 * tests is Sat 26 Dec 2026, 14:05 IST.
 *
 * [text, what it means, asked]. asked: the message comes right after our own time question.
 *   none                 no time in it (the chat, or the STOP question, as before)
 *   after dN hh:mm       not before that time on day N (0 = today)
 *   win dN hh:mm-hh:mm   any time between the two
 *   at dN hh:mm          that very time
 *   in N                 N minutes from now
 *   ask                  a before or after sentence about a call that cannot be read
 */
export const NEW_FORTY: ReadonlyArray<readonly [string, string, boolean?]> = [
  ['busy now, call after 7', 'after d0 19:00'],
  ['call me post 5pm pls', 'after d0 17:00'],
  ['abhi meeting mein hoon 6 ke baad karna', 'after d0 18:00'],
  ['sir 4 baje ke baad available hu', 'after d0 16:00'],
  ['only after 5:30 pm', 'after d0 17:30'],
  ['please dont call before 4', 'after d0 16:00'],
  ["don't call before 11 am tomorrow", 'after d1 11:00'],
  ['kal 11 baje ke baad', 'after d1 11:00'],
  ['kal 12 se pehle', 'win d1 09:00-12:00'],
  ['mon after 4', 'after d2 16:00'],
  ['any time after 3', 'after d0 15:00'],
  ['anytime today', 'win d0 09:00-20:45'],
  ['kabhi bhi', 'win d0 09:00-20:45', true],
  ['call me in half an hour', 'in 30'],
  ['aadhe ghante baad', 'in 30'],
  ['2 ghante baad call karna', 'in 120'],
  ['after 45 minutes', 'in 45'],
  ['in an hour', 'in 60'],
  ['call me in the evening', 'win d0 17:00-20:00'],
  ['shaam ko call karna', 'win d0 17:00-20:00'],
  ['kal subah call karna', 'win d1 09:00-12:00'],
  ['sunday evening pls', 'win d1 17:00-20:00'],
  ['between 5 and 7 pm', 'win d0 17:00-19:00'],
  ['5 se 7 ke beech', 'win d0 17:00-19:00'],
  ['today 6-7 pm', 'win d0 18:00-19:00'],
  ['not before evening', 'after d0 17:00'],
  ['5 ya 6 baje', 'win d0 17:00-18:00'],
  ['6 ke baad hi', 'after d0 18:00'],
  ['not before 10 tomorrow', 'after d1 10:00'],
  ['office se 7 baje nikalta hu uske baad call karo', 'ask'],
  ['after 3 rounds of interview?', 'none'],
  ['after 12th i did bca', 'none'],
  ['i have 3 years after graduation', 'none'],
  ['can join after 2 months', 'none'],
  ['notice period is 30 days, can join after 15 jan', 'none'],
  ['is the office open after 6?', 'none'],
  ['i worked from 10 to 7 in my last job', 'none'],
  ['never call me after 6', 'none'],
  ["don't call me again", 'none'],
  ['stop calling after 6', 'none'],
];
