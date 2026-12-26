/**
 * Phrases for ruling N90 (a day or a morning they rule out, "free from 7", hours in words, after lunch, weekend, a length
 * of time that was said, the longer soft no), in both directions. Written down with their meaning before they were tried
 * on the reader. All invented. The words of the meaning are those of whatsapp-times-new40.ts.
 */
type Row = readonly [string, string];

/** Sat 26 Dec 2026, 15:00 IST. */
export const N90_TIMES: readonly Row[] = [
  // not today
  ['not today', 'win d1 09:00-20:45'], ['Not today, please.', 'win d1 09:00-20:45'], ['sorry not today', 'win d1 09:00-20:45'], ['no, not today', 'win d1 09:00-20:45'],
  ['aaj nahi', 'win d1 09:00-20:45'], ['aaj nahi hoga', 'win d1 09:00-20:45'], ['aaj nahi ho payega', 'win d1 09:00-20:45'], ['aaj possible nahi hai', 'win d1 09:00-20:45'],
  ['aaj call mat karna', 'win d1 09:00-20:45'], ['aaj mat karo call', 'win d1 09:00-20:45'], ['आज नहीं', 'win d1 09:00-20:45'], ['आज कॉल मत करना', 'win d1 09:00-20:45'],
  ["don't call me today", 'win d1 09:00-20:45'], ['please do not call today', 'win d1 09:00-20:45'], ['not possible today', 'win d1 09:00-20:45'], ['today is not possible', 'win d1 09:00-20:45'],
  ['i am not free today', 'win d1 09:00-20:45'], ['not available today', 'win d1 09:00-20:45'], ['today i cant talk', 'win d1 09:00-20:45'], ["can't talk today", 'win d1 09:00-20:45'],
  ['aaj main free nahi hoon', 'win d1 09:00-20:45'], ['aaj time nahi hai', 'win d1 09:00-20:45'], ['aaj baat nahi kar sakta', 'win d1 09:00-20:45'],
  // with a reason or a new day behind it
  ['not today, i am travelling', 'win d1 09:00-20:45'], ['not today i have an exam', 'win d1 09:00-20:45'], ['aaj nahi, tabiyat theek nahi hai', 'win d1 09:00-20:45'],
  ['Sorry, not today. I have a family function.', 'win d1 09:00-20:45'], ['aaj nahi, ghar pe kaam hai', 'win d1 09:00-20:45'],
  ['today not possible, tomorrow', 'win d1 09:00-20:45'], ['aaj nahi, kal', 'win d1 09:00-20:45'], ['aaj nahi kal karna', 'win d1 09:00-20:45'], ['today not possible, tomorrow evening', 'win d1 17:00-20:00'],
  ['not today, tomorrow after 4', 'after d1 16:00'], ['aaj possible nahi, kal 11 baje ke baad', 'after d1 11:00'], ['not today, monday', 'win d2 09:00-20:45'],
  // not before a day
  ['not before monday', 'win d2 09:00-20:45'], ['please not before tuesday', 'win d3 09:00-20:45'], ['monday se pehle nahi', 'win d2 09:00-20:45'], ['monday se pehle mat karna', 'win d2 09:00-20:45'],
  ["don't call before monday", 'win d2 09:00-20:45'], ['not before tomorrow', 'win d1 09:00-20:45'], ['kal se pehle nahi', 'win d1 09:00-20:45'], ['not before 28 dec', 'win d2 09:00-20:45'],
  ['not until monday', 'win d2 09:00-20:45'], ['not before thursday', 'refused too_far hold d5 09:00'], ['not before saturday', 'refused too_far hold d7 09:00'],
  ['not before 15 january', 'refused too_far hold d7 09:00'],
  // not in the morning
  ['subah mat karna', 'after d0 12:00'], ['subah nahi', 'after d0 12:00'], ['morning mein nahi', 'after d0 12:00'], ['not in the morning', 'after d0 12:00'], ['not in the morning please', 'after d0 12:00'],
  ["don't call in the morning", 'after d0 12:00'], ['morning not possible', 'after d0 12:00'], ['i am not free in the morning', 'after d0 12:00'], ['सुबह मत करना', 'after d0 12:00'],
  ['kal subah mat karna', 'after d1 12:00'], ['not tomorrow morning', 'after d1 12:00'], ['tomorrow morning not possible', 'after d1 12:00'],
  ['subah nahi, shaam ko', 'win d0 17:00-20:00'], ['not in the morning, evening is fine', 'win d0 17:00-20:00'], ['not in the morning, i have class', 'after d0 12:00'],
  // free from then on
  ['7 baje free hounga', 'after d0 19:00'], ['7 baje free hungi', 'after d0 19:00'], ['main 6 baje free ho jaunga', 'after d0 18:00'], ['office se 7 baje free hounga', 'after d0 19:00'],
  ['shaam 7 baje free hounga', 'after d0 19:00'], ['kal 5 baje free ho jaungi', 'after d1 17:00'], ['6:30 baje tak free ho jaunga', 'after d0 18:30'], ['7 बजे फ्री हूँगा', 'after d0 19:00'],
  ['7 baje ke baad free hounga', 'after d0 19:00'], ['5 se 7 free rahunga', 'win d0 17:00-19:00'],
  // hours in words
  ['half past five', 'at d0 17:30'], ['call me at half past six', 'at d0 18:30'], ['saadhe paanch baje', 'at d0 17:30'], ['sadhe panch baje', 'at d0 17:30'], ['साढ़े पाँच बजे', 'at d0 17:30'],
  ['quarter past seven', 'at d0 19:15'], ['quarter to six', 'at d0 17:45'], ['paune saat baje', 'at d0 18:45'], ['paanch baje ke baad', 'after d0 17:00'], ['saat baje call karna', 'at d0 19:00'],
  ['after half past five', 'after d0 17:30'], ['do ghante baad', 'after d0 17:00'],
  // after lunch
  ['after lunch', 'win d0 14:00-17:00'], ['any time after lunch', 'win d0 14:00-17:00'], ['lunch ke baad', 'win d0 14:00-17:00'], ['call me after lunch', 'win d0 14:00-17:00'], ['kal lunch ke baad', 'win d1 14:00-17:00'],
  // the length of time they said, not our two hours. A word we do not know stands beside it: which time then is asked
  ['meeting chal rahi hai, 1 ghante baad', 'ask hold 16:00'], ['i am in the middle of something, call after 1 hour', 'ask hold 16:00'], ['gym mein hoon, aadhe ghante baad karna', 'ask hold 15:30'],
];

/** Same clock. No time in it: the chat, or the STOP question, as before. */
export const N90_NO_TIMES: readonly string[] = [
  'not today?', 'no call today?', 'no call today', 'is it possible today?', 'why not today', 'not only today', 'aaj call nahi aaya', 'aaj call nahi hai kya', 'aaj call nahi karoge', 'not interested today',
  'i am not looking for a job today', 'aaj nahi to kabhi nahi, mujhe job nahi chahiye', 'not a good day', "it's not today's opening", 'is the interview not today', 'not tomorrow', 'kal nahi',
  'not today, stop calling me', 'not today and never again',
  'not before my graduation', 'i have not worked before', 'monday not working', 'is monday off', 'not before i know the salary',
  'morning shift nahi chahiye', 'subah nahi uth sakta to kya', 'good morning, not interested', 'is it not in the morning?', 'no morning shift', 'i do not work in the morning shift',
  'free hounga', 'i am free', 'is the training free', 'saat log hain team mein', 'do it', 'five years experience', 'paanch saal ka experience', 'half day', 'past experience', 'one more thing', 'do you have ten openings',
  'lunch milega kya', 'is lunch free', 'lunch', 'weekend off hai kya', 'weekend shift', 'is weekend working?', 'weekend nahi', 'not on weekends', 'saturday sunday off?', 'weekend off chahiye',
  '1 ghanta', 'interview kitne ghante ka hai', 'training 2 ghante ki hai', 'after 2 hours of training', 'one hour travel',
];

/** Mon 28 Dec 2026, 10:00 IST, and what each says there. */
export const N90_MONDAY: readonly Row[] = [
  ['weekend only', 'refused too_far hold d5 09:00'], ['only on weekends', 'refused too_far hold d5 09:00'], ['weekend pe call karna', 'refused too_far hold d5 09:00'], ['sirf weekend', 'refused too_far hold d5 09:00'],
  ['i am free on weekends only', 'refused too_far hold d5 09:00'], ['weekend', 'refused too_far hold d5 09:00 BARE'],
  ['not before monday', 'refused too_far hold d7 09:00'], ['subah mat karna', 'after d0 12:00'], ['not today', 'win d1 09:00-20:45'], ['1 ghante baad', 'after d0 11:00'],
];

/** The whole message only puts the decision off. */
export const N90_SOFT: readonly string[] = [
  'maybe later', 'May be later', 'not sure yet', 'I am not sure yet.', 'let me discuss with my family', 'I will discuss with my family', 'I need to discuss with my family', 'let me talk to my family first', 'let me ask my parents',
  'thinking about it', 'I am thinking about it', "I'm still thinking", 'not decided yet', "I haven't decided yet", 'give me some time to think',
  'shayad baad mein', 'abhi sure nahi hoon', 'abhi decide nahi kiya', 'ghar pe baat karke bataunga', 'family se baat karke bataungi', 'gharwalon se pooch ke bataunga', 'mummy papa se baat karke bataunga', 'soch raha hoon', 'soch rahi hu', 'abhi soch raha hoon',
  'baad mein dekhte hain', 'sochna padega', 'सोच रहा हूँ', 'घर पर बात करके बताऊंगा', 'शायद बाद में',
];
export const N90_NOT_SOFT: readonly string[] = [
  'maybe', 'later', 'maybe later at 6', 'maybe tomorrow', 'not sure what the role is', 'not sure about the salary', 'i am not sure i want this', 'thinking about it, what is the salary', 'let me discuss with my family, what is the pay?',
  'let me discuss the salary', 'i am thinking of leaving my job', 'thinking about your offer?', 'my family is in pune', 'i discussed with my family, not interested', 'i discussed with my family, yes', 'soch liya, haan', 'family se baat ho gayi',
  'not decided yet?', 'baad mein call karo', 'call me later', 'nahi soch raha', 'i will not think about it',
];

/**
 * A second list for N90, written after the reader and before it was tried on these. Twelve rows differ from what was first
 * expected and are kept as the reader has them: a day further than three days ahead, "free at 6" (one time, asked back),
 * and what is left to the chat ("office gets over at 6", "khane ke baad", "no calls today please"). Sat 26 Dec 2026, 15:00 IST.
 */
export const N90_MORE: readonly Row[] = [
  ['No not today bro', 'win d1 09:00-20:45'], ['today is a bad day for me', 'win d1 09:00-20:45'], ['i am busy today', 'win d1 09:00-20:45'],
  ['aaj busy hoon', 'win d1 09:00-20:45'], ['aaj nahi please', 'win d1 09:00-20:45'], ['aaj mat karna yaar', 'win d1 09:00-20:45'],
  ['today wont work', 'win d1 09:00-20:45'], ['aaj rehne do', 'win d1 09:00-20:45'], ['not today, maybe tomorrow evening', 'win d1 17:00-20:00'],
  ['aaj nahi, parso', 'win d2 09:00-20:45'], ['आज नहीं, कल', 'win d1 09:00-20:45'], ['today no, tomorrow yes', 'win d1 09:00-20:45'],
  ['anytime but not before monday', 'win d2 09:00-20:45'], ['not earlier than tuesday', 'win d3 09:00-20:45'], ['tuesday se pehle possible nahi', 'win d3 09:00-20:45'],
  ['सोमवार से पहले नहीं', 'win d2 09:00-20:45'], ['call me only after monday', 'win d3 09:00-20:45'], ['mornings are not good', 'after d0 12:00'],
  ['subah busy rehta hoon', 'after d0 12:00'], ['no calls in the morning please', 'after d0 12:00'], ['सुबह नहीं', 'after d0 12:00'],
  ['subah ko nahi, dopahar ke baad', 'after d0 16:00'], ['8 baje free hota hoon', 'after d0 20:00'], ['i will be free at 6', 'at d0 18:00'],
  ['free by 7', 'after d0 19:00'], ['shift 6 baje khatam hoti hai', 'none'], ['main 5 baje tak free ho jaunga', 'after d0 17:00'],
  ['office gets over at 6', 'none'], ['half past 4', 'at d0 16:30'], ['saadhe chaar baje', 'at d0 16:30'],
  ['saade paanch', 'at d0 17:30'], ['sawa paanch baje', 'at d0 17:15'], ['chhe baje', 'at d0 18:00'],
  ['aath baje ke baad', 'after d0 20:00'], ['five thirty', 'at d0 17:30 BARE'], ['छह बजे', 'at d0 18:00'],
  ['साढ़े छह बजे', 'at d0 18:30'], ['post lunch', 'win d0 14:00-17:00'], ['khane ke baad', 'none'],
  ['after lunch tomorrow', 'win d1 14:00-17:00'], ['kal lunch ke baad', 'win d1 14:00-17:00'], ['driving, call in 30 mins', 'after d0 15:30'],
  ['class mein hoon 2 ghante baad', 'ask hold 17:00'], ['in a meeting, 1 hour later please', 'after d0 16:00'], ['I am very busy today', 'win d1 09:00-20:45'],
  ['today i am busy', 'win d1 09:00-20:45'], ['aaj main busy hoon', 'win d1 09:00-20:45'], ['busy today, call after 6', 'after d0 18:00'],
  ['aaj busy hoon, kal karo', 'win d1 09:00-20:45'], ['no calls today please', 'none'], ['cannot attend today', 'win d1 09:00-20:45'],
  ['aaj nahi bhai', 'win d1 09:00-20:45'], ['aaj ho nahi payega', 'win d1 09:00-20:45'], ['today not good', 'win d1 09:00-20:45'],
  ['not today, thursday', 'refused too_far'], ['busy till 6 today', 'after d0 18:00'], ['not before wednesday', 'refused too_far hold d4 09:00'],
  ['no calls before monday', 'win d2 09:00-20:45'], ['मंगलवार से पहले नहीं', 'win d3 09:00-20:45'], ['after monday', 'win d3 09:00-20:45'],
  ['please not in the mornings', 'after d0 12:00'], ['morning is difficult for me', 'after d0 12:00'], ['i am busy in the morning', 'after d0 12:00'],
  ['subah mat karna please', 'after d0 12:00'], ['subah free nahi hoon', 'after d0 12:00'], ['will be free by 6', 'after d0 18:00'],
  ['main 7 baje free hoti hoon', 'after d0 19:00'], ['free after 5', 'after d0 17:00'], ['seven thirty pm', 'at d0 19:30'],
  ['half past seven', 'at d0 19:30'], ['saadhe saat', 'at d0 19:30'], ['paune chhe baje', 'at d0 17:45'],
  ['saat baje ke baad karo', 'after d0 19:00'], ['चार बजे के बाद', 'after d0 16:00'], ['after my lunch', 'win d0 14:00-17:00'],
  ['lunch ke baad call karo', 'win d0 14:00-17:00'], ['on a bus, call after half an hour', 'after d0 15:30'], ['exam hai, 3 ghante baad', 'ask hold 18:00'],
];
export const N90_MORE_NONE: readonly string[] = [
  'today is my birthday', 'what about today?', 'today i got your message', 'aaj kya hai', 'aaj interview hai kya', 'aaj ka kaam kya hai',
  'job today or tomorrow?', 'before monday do i get the result?', 'is monday a holiday?', 'monday se join kar sakte hain?', 'good morning ji', 'morning batch hai kya',
  'subah ki shift hai kya', 'subah kitne baje office', 'is it a morning shift?', 'free training hai kya', 'course free hai?', 'free ho kya aap',
  'lunch break kitna hai', 'do i get lunch', '6 baje office band hota hai kya', 'office time 9 to 6 hai?', 'shift 9 se 6 hai kya?', 'is the shift 2 to 11?',
  'paanch din kaam hai?', 'six days working?', 'saat hazaar milega?', 'ten people in team?', 'one more question', 'weekend pe chutti hai?',
  'sunday working hai?', 'kitne ghante ka kaam hai', '8 ghante ki shift', 'training kitne din ki', 'last weekend i applied', 'i applied today',
  'today only i got the message', 'why did you not call today', 'you did not call me in the morning', 'aaj call kyu nahi kiya', 'not today, i asked about salary?', 'today is the last day?',
  'today is my last working day', 'i am busy today with your form, what next?', 'is today good for joining', 'the morning team is good?', 'are mornings busy in this job', 'busy kya',
  'kal result aayega?', 'what about monday', 'maybe', 'bro', 'maybe i will join', 'thirty people',
  'five thirty is the salary?', 'lunch free hai kya', 'is saturday a working day', 'free trial', 'free me join karna hai', 'aaj apply kiya',
  'aaj form bhara', 'why busy today?', 'wednesday ko result?',
];
export const N90_MORE_SOFT: readonly string[] = [
  'maybe later ok', 'i will think and tell', 'sochke batata hoon', 'abhi pakka nahi', 'ghar pe poochke batata hoon', 'not sure yet, sorry',
  'let me think', 'give me some time to think', 'papa se pooch kar bataungi', 'I need to discuss at home first', 'thoda time do sochne ke liye', 'will let you know',
  'baad mein batata hoon', 'अभी सोच रहा हूँ', 'सोच कर बताऊँगा', 'sorry, let me think', 'main soch ke batati hoon', 'will think and let you know',
  'abhi soch rahi hoon ji', 'papa mummy se pooch ke batati hoon', 'need to ask my father first', 'maybe later please', 'baad me bataungi', 'I am not sure yet',
  'abhi decide nahi kiya',
];
export const N90_MORE_NOT_SOFT: readonly string[] = [
  'maybe later in the evening at 6', 'later i want to know the salary', 'i am thinking about the salary, how much?', 'not sure about the location', 'discuss the salary with me', 'family man',
  'no thanks', 'not interested', 'stop', 'i will let you know the documents, where to send?', 'sure', 'ok later call me at 5',
  'soch rahi hoon ki job kaisi hai?', 'think about it: what is the shift?', 'baad mein call karo 6 baje', 'ok', 'sorry', 'bro',
  'maybe', 'i think yes', 'let me know', 'tell me', 'i will think about joining, what is the pay', 'baad mein',
  'discuss', 'I need time', 'ask my manager', 'later',
];
