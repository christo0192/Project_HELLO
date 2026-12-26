/**
 * What short typed WhatsApp answers mean to a careful person in India, when the newest thing on
 * the phone is one simple question of ours ("Shall I call you on Sat at 5 PM?").
 *
 * Written from the rules only, before the reader (natural-read.ts) was opened.
 *
 *   yes       agrees to the question
 *   explicit  says by itself that a call is wanted, or that they are interested
 *   ok        a filler that may mean yes (needs a clear question to count)
 *   no        says no to the question
 *   thumb     a thumbs up and nothing else: never a booking
 *   stop      wants no more calls or messages
 *   none      anything else: a question, a condition, a delay, a time, a greeting, two answers at once
 */
export type Meaning = 'yes' | 'explicit' | 'ok' | 'no' | 'thumb' | 'stop' | 'none';

export const WORDS: Array<[string, Meaning]> = [
  // plain yes, with the spellings people use
  ['yes', 'yes'], ['Yes', 'yes'], ['YES', 'yes'], ['yes.', 'yes'], ['yes!', 'yes'], ['yes!!', 'yes'],
  ['yess', 'yes'], ['yesss', 'yes'], ['yea', 'yes'], ['yeah', 'yes'], ['yep', 'yes'], ['yup', 'yes'],
  ['ya', 'yes'], ['yaa', 'yes'], ['ys', 'yes'], ['yse', 'yes'], ['y', 'yes'], ['yes pls', 'yes'],
  ['yes please', 'yes'], ['yes plz', 'yes'], ['yes sir', 'yes'], ['yes mam', 'yes'], ["yes ma'am", 'yes'],
  ['yes madam', 'yes'], ['yes maam', 'yes'], ['yes sure', 'yes'], ['sure', 'yes'], ['sure sir', 'yes'],
  ['yes thank you', 'yes'], ['yes thanks', 'yes'], ['yes ok', 'yes'], ['ok yes', 'yes'], ['okay yes', 'yes'],
  ['yes of course', 'yes'], ['of course', 'yes'], ['definitely', 'yes'], ['yes 👍', 'yes'], ['yes 🙏', 'yes'],
  ['yes yes', 'yes'], ['yes that works', 'yes'], ['that works', 'yes'], ['works for me', 'yes'],
  ['yes you can', 'yes'], ['yes u can', 'yes'], ['yes i am free', 'yes'], ['yes confirm', 'yes'],
  ['confirmed', 'yes'], ['yes confirmed', 'yes'], ['yes go ahead', 'yes'], ['go ahead', 'yes'],
  // Hinglish and Hindi yes
  ['haan', 'yes'], ['haa', 'yes'], ['han', 'yes'], ['ha', 'yes'], ['haan ji', 'yes'], ['han ji', 'yes'],
  ['ji haan', 'yes'], ['ji han', 'yes'], ['jee haan', 'yes'], ['haanji', 'yes'], ['hanji', 'yes'],
  ['ji', 'ok'], ['bilkul', 'yes'], ['ji bilkul', 'yes'], ['haan bilkul', 'yes'], ['zaroor', 'yes'],
  ['हाँ', 'yes'], ['हां', 'yes'], ['हा', 'yes'], ['जी हाँ', 'yes'], ['जी', 'ok'], ['haan kar do', 'yes'],
  ['haan kar dijiye', 'yes'], ['haan theek hai', 'yes'], ['ho', 'none'],
  // says by itself that a call is wanted
  ['yes call me', 'explicit'], ['call me', 'explicit'], ['pls call me', 'explicit'], ['please call me', 'explicit'],
  ['please call', 'explicit'], ['yes please call', 'explicit'], ['you can call me', 'explicit'],
  ['you can call', 'explicit'], ['u can call me', 'explicit'], ['call me now', 'explicit'], ['call now', 'explicit'],
  ['call kar do', 'explicit'], ['call karo', 'explicit'], ['call kijiye', 'explicit'], ['haan call karo', 'explicit'],
  ['call kar lijiye', 'explicit'], ['yes, call me', 'explicit'], ['yes, call then', 'yes'], ['haan call then', 'yes'],
  ['interested', 'explicit'], ['i am interested', 'explicit'], ["i'm interested", 'explicit'], ['im interested', 'explicit'],
  ['yes i am interested', 'explicit'], ['yes interested', 'explicit'], ['intrested', 'explicit'],
  ['yes i am intrested', 'explicit'], ['yes im intrested', 'explicit'], ['very interested', 'explicit'],
  ['call me please', 'explicit'], ['yes u can call me', 'explicit'], ['pls call', 'explicit'], ['plz call me', 'explicit'],
  // a filler that may mean yes
  ['ok', 'ok'], ['Ok', 'ok'], ['OK', 'ok'], ['okay', 'ok'], ['okk', 'ok'], ['okkk', 'ok'], ['okey', 'ok'], ['oky', 'ok'],
  ['k', 'ok'], ['kk', 'ok'], ['ok sir', 'ok'], ['ok mam', 'ok'], ['ok maam', 'ok'], ["ok ma'am", 'ok'], ['ok ji', 'ok'],
  ['okay thanks', 'ok'], ['ok thanks', 'ok'], ['ok thank you', 'ok'], ['ok sure', 'yes'], ['ok done', 'ok'], ['done', 'ok'],
  ['fine', 'ok'], ["that's fine", 'ok'], ['thats fine', 'ok'], ['ok fine', 'ok'], ['theek hai', 'ok'], ['thik hai', 'ok'],
  ['thik h', 'ok'], ['tik hai', 'ok'], ['theek h', 'ok'], ['ok theek hai', 'ok'], ['accha', 'ok'], ['acha', 'ok'],
  ['acha thik hai', 'ok'], ['ठीक है', 'ok'], ['alright', 'ok'], ['ok great', 'ok'], ['cool', 'ok'], ['chalega', 'ok'],
  ['ok 👍', 'ok'], ['noted', 'ok'], ['hmm', 'none'], ['hm', 'none'],
  // thumbs up
  ['👍', 'thumb'], ['👍👍', 'thumb'], ['👍🏻', 'thumb'], ['👍🏽', 'thumb'], ['👍🏿', 'thumb'],
  // no
  ['no', 'no'], ['No', 'no'], ['NO', 'no'], ['no.', 'no'], ['noo', 'no'], ['nope', 'no'], ['nah', 'no'], ['na', 'no'],
  ['no thanks', 'no'], ['no thank you', 'no'], ['no sir', 'no'], ['no mam', 'no'], ['nahi', 'no'], ['nahin', 'no'],
  ['nhi', 'no'], ['nai', 'no'], ['ji nahi', 'no'], ['nahi ji', 'no'], ['nahi chahiye', 'no'], ['नहीं', 'no'], ['जी नहीं', 'no'],
  ['no no', 'no'], ['not interested', 'no'], ['i am not interested', 'no'], ['no not interested', 'no'],
  ['no i am not interested', 'no'], ['not intrested', 'no'], ['interested nahi hu', 'no'], ['interested nahi hoon', 'no'],
  ['no need', 'no'], ['mat karo', 'no'],
  // stop
  ['stop', 'stop'], ['STOP', 'stop'], ['Stop.', 'stop'], ['unsubscribe', 'stop'], ['stop calling me', 'stop'],
  ['do not call me again', 'stop'], ["don't call me again", 'stop'],
  // not an answer: a condition, a delay, a question, both at once, a time, small talk
  ['yes but after 6', 'none'], ['yes but not now', 'none'], ['yes but not today', 'none'], ['ok but later', 'none'],
  ['ok call later', 'none'], ['yes later', 'none'], ['not now', 'none'], ['no not now', 'none'], ['not today', 'none'],
  ['no not today', 'none'], ['later', 'none'], ['call me later', 'none'], ['abhi nahi', 'none'], ['aaj nahi', 'none'],
  ['baad mein', 'none'], ['baad me call karo', 'none'], ['haan lekin abhi nahi', 'none'], ['yes?', 'none'], ['ok?', 'none'],
  ['yes or no', 'none'], ['yes no', 'none'], ['no yes', 'none'], ['no call me', 'none'], ['no problem', 'none'],
  ['no issues', 'none'], ['no worries', 'none'], ['no prob', 'none'], ['no experience', 'none'], ['no idea', 'none'],
  ['yes what is the salary', 'none'], ['yes what is the role?', 'none'], ['ok what is the salary', 'none'],
  ['yes i have 2 years experience', 'none'], ['yes i applied', 'none'], ['yes 5 pm', 'none'], ['yes tomorrow', 'none'],
  ['ok tomorrow', 'none'], ['ok 6 pm', 'none'], ['no 6 pm', 'none'], ['call me tomorrow', 'none'], ['call me at 6', 'none'],
  ['call me after 6', 'none'], ['kal karna', 'none'], ['hi', 'none'], ['hello', 'none'], ['good morning', 'none'],
  ['thanks', 'none'], ['thank you', 'none'], ['thanku', 'none'], ['?', 'none'], ['who is this', 'none'], ['kaun', 'none'],
  ['yes who is this', 'none'], ['maybe', 'none'], ['shayad', 'none'], ['let me see', 'none'], ['dekhte hain', 'none'],
  ['will try', 'none'], ['bata dunga', 'none'], ['i am busy', 'none'], ['busy', 'none'], ['in a meeting', 'none'],
  ['is it remote', 'none'], ['ok wait', 'none'], ['wait', 'none'], ['ruko', 'none'], ['why not', 'none'],
  ['yes stop', 'none'], ['ok stop', 'none'], ['are you a bot', 'none'], ['are you interested', 'none'],
  ['not sure', 'none'], ['i am not sure', 'none'], ['not fine', 'none'], ['not ok', 'none'], ['ok not interested', 'no'],
  ['👎', 'none'], ['🙏', 'none'], ['😊', 'none'], ['❤️', 'none'], ['call mat karo', 'none'], ["don't call", 'none'],
  ['do not call now', 'none'], ['when will you call', 'none'], ['will you call me', 'none'], ['can you call me', 'none'],
  ['did you call me', 'none'], ['yes i will let you know', 'none'], ['ok i will let you know', 'none'],
  ['yes i am working', 'none'], ['yes but i am not interested', 'none'], ['haan par abhi busy hu', 'none'],
  ['yes i got a job', 'none'], ['already got a job', 'none'], ['yes i want to stop', 'none'],
];

/** The code reads another meaning, and the table is right. Text, why it matters. */
export const WRONG: Array<[string, string]> = [
  ['yes please call', 'read as a plain yes, not as "I want a call": a cold lead is asked once more'],
];
/** The code gives no answer: the text goes to the chat model. Nothing wrong is done, but nothing is done either. */
export const UNREAD: Array<[string]> = [
  // plain yes in everyday Hinglish and short English
  ['haanji'], ['hanji'], ['ha'], ['jee haan'], ['bilkul'], ['ji bilkul'], ['haan bilkul'], ['zaroor'], ['haan kar dijiye'],
  ['yaa'], ['ys'], ['yse'], ['y'], ['yes that works'], ['that works'], ['works for me'], ['yes you can'], ['yes u can'],
  ['yes i am free'], ['yes confirm'], ['confirmed'], ['yes confirmed'],
  // asks for the call
  ['please call'], ['you can call'], ['call kar lijiye'], ['pls call'],
  // ok
  ['k'], ['done'], ['fine'], ["that's fine"], ['thats fine'], ['thik h'], ['tik hai'], ['theek h'], ['accha'], ['acha'],
  ['acha thik hai'], ['alright'], ['ok great'], ['cool'], ['chalega'],
  // no
  ['noo'], ['na'], ['mat karo'], ['ok not interested'],
];
/** The code differs and is right on second look. Text, the code's meaning, why. */
export const CODE_IS_RIGHT: Array<[string, Meaning, string]> = [
  ['yes?', 'thumb', 'a yes typed as a question: our question goes once more'],
  ['ok?', 'thumb', 'an ok typed as a question: our question goes once more'],
  ['call mat karo', 'stop', 'the owner rule of before: words that forbid calls stop the number; the safest reading'],
  ["don't call", 'stop', 'the owner rule of before: words that forbid calls stop the number; the safest reading'],
  ['noted', 'none', 'no agreement to a time in it'],
];
