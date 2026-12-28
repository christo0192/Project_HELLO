/**
 * whatsapp/natural-when.ts: do the unanswered messages of a chat turn ask for a call time? (M066, only with everyday
 * times on.)
 *
 * natural-time.ts reads a whole message that is nothing but a time. In a longer talk people ask instead: "Now isn't a
 * good time. Can we do tomorrow at 5?", "7 instead?", "toh call kab kar sakte ho?". The model often answers those in its
 * own words and nothing is offered. This reader finds such a sentence and hands its time to natural-time.ts:
 *
 *   when     what natural-time.ts says about the time in it: asked back, or free times offered
 *   null     no readable time, but they ask when the call can be, or for another time: the list
 *
 * It decides only which question of ours goes; nothing is booked or called on it. In doubt it finds nothing: a sentence
 * about the job, the past, another person or another interview is never a call time, whatever time stands in it. A weak
 * sign ("is 6 ok?", "what about Tuesday?") counts only while the talk is about the call.
 * Pure: the caller's clock only, no I/O, never throws, never logs.
 */
import { slotOf } from './book-time.js';
import { HINDI, SPELLING, readTimeWish, type TimeWish } from './natural-time.js';

export interface CallTimeAsked {
  /** Null: the list of times. */
  when: Exclude<TimeWish, { k: 'none' } | { k: 'ask' }> | null;
  /** The sentence names a day itself. */
  day: boolean;
  /** The sentences of the turn that are not about the time of the call. */
  rest: string[];
  /** A clear wish for the call ("can you call me at 7?"), not only a time that fits ("evening is best"). */
  sure: boolean;
  /** They only ruled a time out. */
  out?: true;
}

/** More Hindi words in Devanagari, for the sentences around a time. */
const MORE_HINDI: Readonly<Record<string, string>> = Object.freeze({
  'रद्द': 'cancel', 'हटा': 'hata', 'कैंसिल': 'cancel', 'रहने': 'rehne', 'गया': 'gaya', 'किया': 'kiya', 'कब': 'kab', 'कितने': 'kitne', 'किस': 'kis', 'समय': 'time', 'टाइम': 'time', 'वक्त': 'time', 'वक़्त': 'time', 'बदल': 'badal', 'सकते': 'sakte',
  'हैं': 'hai', 'हो': 'ho', 'क्या': 'kya', 'आप': 'aap', 'हम': 'hum', 'करेंगे': 'karenge', 'करेंगी': 'karenge', 'करोगे': 'karoge', 'करोगी': 'karoge',
  'आएगा': 'aayega', 'आएगी': 'aayega', 'आयेगा': 'aayega', 'आयेगी': 'aayega', 'होगी': 'hogi', 'कोई': 'koi', 'मिल': 'mil', 'दूसरा': 'dusra', 'दूसरे': 'dusra',
  'रख': 'rakh', 'रहेगा': 'rahega', 'लीजिए': 'lijiye', 'लीजिये': 'lijiye', 'दीजिये': 'dijiye', 'पाएंगे': 'payenge', 'पाएँगे': 'payenge', 'पाओगे': 'payenge',
  'करें': 'kare', 'दे': 'de', 'जगह': 'jagah', 'की': 'ki', 'का': 'ka', 'मेरा': 'mera', 'मेरी': 'mera', 'मेरे': 'mera', 'शिफ्ट': 'shift', 'ऑफिस': 'office',
  'जॉइनिंग': 'joining', 'काम': 'kaam', 'इंटरव्यू': 'interview', 'होता': 'hota', 'होती': 'hota', 'छुट्टी': 'chutti', 'सैलरी': 'salary', 'ट्रेनिंग': 'training',
});

/** Never about the time of this call: the job, a result, the past, how long it takes, other people, another talk. */
const DOUBT = new RegExp('\\b(?:' + [
  'shifts?', 'salary', 'pay|paid|payment|stipend|incentives?', 'join\\w*', 'results?', 'notice', 'experience|exp', 'years?|yrs?|saal|months?|mahin\\w+|weeks?|hafte',
  'interviews?', 'rounds?', 'training|batch(?:es)?|courses?|class(?:es)?|exams?|tests?', 'holidays?|chutti|leaves?|off', 'working|hours|office (?:is|time|timings?|opens?|kab|kitne|start)',
  'jobs?', 'part time|full time|hybrid|remote', 'lunch(?! (?:time|hour))|dinner|breakfast', 'train|bus|flight', 'lpa|lakhs?|ctc|percent|rupees|rs|cgpa|marks|age',
  'cv|resume|documents?|docs|details?|jd|link|address|location|offer|selection|selected|mail|email|send\\w*|sent|share|bhej\\w*', 'apply|application', 'decide|think',
  'come|visit|walk ?in|reach\\w*|aana|pahunch\\w*', 'why (?!not|dont we)|kyun|kyu|kyon', '(?:option|number|point|question|stage|grade|level|semester|floor|flat) \\d+',
  // the past, and what always happens
  'did|was|were|had|been|told|said|called|phoned|rang|spoke|i read|read it|talked|discussed|missed|received|came|yesterday|last|tha|thi|the_|aaya|aayi|kaha|bola|bataya|since|hota|hoti|hote|padta|padti|milti|milta|karni|starts?|end|ends|started|finish\\w*|shuru|khatam',
  // a call taken back, a call that was, talks with others, their own phone
  'cancel\\w*|remove|delete|withdraw\\w*|scrap|hata\\w*|stop|avoid', '(?:forget|drop|skip|leave) (?:\\d|the|that|this|my|it|tomorrows|todays)', 'rehne', 'nobody|no one', 'kiya|kiye|gaya|got|cut', '(?<!your )people|log|logon|family|cousin|uncle|aunty|parents|kisi', '(?<!free |available )all day|din bhar|phone (?:par|pe) baat kar(?:ta|ti|na|ni)\\b', 'new phone|new one|broke|band rahega|switched', '(?:be|am|stay|sit) on (?:the )?(?:phone|call|calls)', 'keep calling|who', 'overtime|late ho|(?:i am|im) late|dangerous|safe',
  '(?:some ?one|some ?body|any ?one)(?! (?:(?:please|to|from|hr|the|your|team) )*(?:call|ring|phone) me\\b)|women|girls|ladies|freshers', 'get up|wake|sleep|go home|utht\\w*|sota|soti', 'do (?:i|we) get', '(?:can|may|shall|should) i (?:confirm|tell|let|answer|decide)', 'let me (?:discuss|think|check|ask|see|talk)',
  'let you know|tell you|bata(?:unga|ungi|ta hoon|ta hu|ti hoon|ti hu)|bata (?:dunga|dungi|doge|dogi)', '\\d to \\d+ (?:fine|ok|okay|good) for you', 'bhi (?:available|free|open)',
  // talks and calls with somebody else: "talk to my family", "Rahul se baat", "Priya ko call", "call my cousin"
  '(?:talk|talking|speak|speaking|discuss|connect|baat) (?:to|with) (?!you\\b|u\\b|me\\b|us\\b|christy\\b)\\w+', '(?:call|phone|ring) (?:my|our|his|her|their) (?!(?:phone|number|mobile|cell|whatsapp|other|new|second|back)\\b)\\w+',
  // how long, how many
  'how (?:long|many|much)|kitn[ai]|der|duration|take|takes|lagega|lagta|minutes|calls',
  // other people
  'hr|manager|recruiter|team|customers?|clients?|leads|learners?|students?|company|companies|firm|wife|husband|brother|sister|bhai ko|friends?|dost|father|mother|papa|mummy|mom|dad|doctor|him|her|them|she|he|they',
  // their own calls and plans, and calls they would make
  '(?:another|other|different|dusr[ai]|doosr[ai]|ek aur) (?:call|meeting|phone)', '(?:have|having|attend\\w*|in|on|mera|meri) (?!(?:the|this|our|your) )(?:an? |my )?(?:\\w+ )?(?:call|meeting)', 'i (?:can|will|could|should|may|ll) (?:call|ring|phone)',
  '(?:can|could|shall|should|may|when|if|will) i (?:call|ring|phone)', 'i call', 'ill (?:call|ring|phone)', '(?:call|phone) karna (?:hoga|hai|padega)', 'main (?:\\w+ ){0,3}(?:call|phone) kar\\w*(?:unga|ungi|u|un)', 'work from home|wfh', 'speak to someone',
].join('|') + ')\\b');

/** "Rahul se baat", "Priya ko call", "भाई को कॉल": a talk with somebody else. Not "aap se", "Tuesday ko", "6 baje se". */
const WITH_OTHERS = /(?:^| )(?!(?:aap|tum|mere|mujh|morning|afternoon|evening|night|hum|christy|baje|am|pm|phir|fir|aaram|subah|dopahar|shaam|raat|aaj|kal|parso|din|weekend|date|time|wapas|ghar|office|yahan|number|[a-z]+day|[a-z]+wa?r|[a-z]+vaar|\d+) )\S+ (?:se (?:\S+ ){0,3}baat|ko (?:\S+ ){0,3}(?:call|phone))(?: |$)/;
const CALL = /\b(?:call|calling me|phone|ring|baat|talk|speak|connect|discuss)\b/;
/** "When can you ...", "tell me when you will ...", "kab", "what time": a question about when, not "when you call". */
const ASKS_WHEN = /\bwhen (?:exactly )?(?:is|are|s|can|could|will|would|shall|should|do|does|may)\b|\bwhens\b|\b(?:tell|know|ask|confirm|say|share)(?: me| us)? when\b|\b(?:what|which) time\b|\bkab\b(?! (?:se|bhi)\b)|\bkitne baje\b|\b(?:kis|kaunse|kaun se|konse) time\b|\bcall (?:ka|ki) time\b|\bcall timing kya\b|\btime kya\b/;
const DOES = /\b(?:can|could|shall|may|should|would|lets|let|chance)\b.*\b(?:do|make|keep|set|fix|have (?:it|a (?:call|chat|slot)))\b|\bmake it\b|\b(?:kar|karo|kare|karen|karein|ho|rakh|mil|de|kr)\b.*\b(?:sakt\w+|skt\w+|pao\w*|paye\w*|payega|lo|loge|logi|doge|dogi|dena|lena|lijiye|dijiye|len|lein|jaye|jayega|jaega)\b|\b(?:rakho|rakhte|rakhen|rakhein|karte)\b/;
/** "Try me at 8", "kal 1 baje try karo". */
const TRY = /\btry (?:again|me|kar\w*|calling)\b/;
const MOVES = /\b(?:move|moved|reschedule|postpone|prepone|push|change|badal\w*|badha\w*|late|delay|aage|peeche)\b/;
const MOVES_WHAT = /\b(?:reschedule|postpone|prepone)\b|\b(?:it|call|time|timing|slot|day|din|baat)\b/;
const OTHER_TIME = /\b(?:another|other|different|else|dusra|doosra|dusre|aur|alternate|new|naya) (?:time|timing|slot|day|din)\b/;
const INSTEAD = /\b(?:instead|ki jagah|ke bajaye|rather)\b/;
const WEAK = /\b(?:about|ok|okay|alright|fine|good|possible|works?|suits?|chalega|chalegi|theek|thik|sahi|better|best|prefer|prefered|preferred|fixed|locked|confirm|confirmed|booked|booking|final|done|pakka|window|perfect|great|free|available|slots?)\b/;
/** "Can you call now?": the call itself, not a time for it. */
const NOW_CALL = /\b(?:call|talk|speak|baat|phone|ring)\b(?: \w+){0,3} (?:now|abhi|immediately)\b|\b(?:now|abhi)(?: \w+){0,2} (?:call|talk|speak|baat|phone|ring)\b/;
const NEGATIVE = /\b(?:not|nahi|mat|dont|cant|cannot|couldnt|wont|isnt|never|no|na|unable|busy)\b/;
/** Her words speak of the call, not of the calls of the job. */
const ABOUT_CALL = /\bcall (?:you|me|now|tomorrow|then|kar|karun|karungi)\b|\b(?:a|the|my|your|our|this) call\b|\b(?:shall i|i can|i ll|i will|ill|which time|other times|see times)\b|\baapko\b.*\bcall\b|कॉल/;
const ABOUT_JOB = /\b(?:shift|working|office|timings?|weeks?|days|salary|training)\b/;

/** "Any time except 5", "5 ke alawa": which time they want is not said. */
const EXCEPT = /\b(?:except|excluding|other than|apart from|but not|alawa|siwa\w*|chhod\w*|chod kar)\b/;
/** "Office till 6, call me after that": after 6. */
const AFTER_THAT = /\b(?:after (?:that|it|this)|us ?ke baad)\b/;
/** A clear wish for this call. */
const TO_US = /\b(?:me|mujhe?|mujhko|we|us|hum|hume|you|u|aap|tum|please|kar\w*|lena|kijiye|lijiye|dijiye|sakt\w+)\b|(?:^|so |then |and |tab |toh )(?:call|ring|phone)\b/;
/** Her question asks for a time that is not one for the call: "What time does your office close?" */
const ASKS_TIME = /\b(?:(?:what|which) (?:time|days?|hours?)|when|kab|kitne baje|how late|till what|until what)\b|\b(?:your|aapk[aie]|current)\b.*\b(?:hours?|timings?|shift|office|class(?:es)?|exam|college)\b/;
const ASKS_CALL = /\b(?:call\w*|phone|talk|speak|baat|chat|connect|free|available|suits?|convenient|prefer|works?|good time|time (?:is )?(?:ok|okay|good|best))\b(?! (?:hours?|timings?|days))|कॉल|फोन|फ़ोन/;

/** ... and names what it is about. "What time should I note?" is about the call. */
const OTHER_SUBJECT = /\b(?:office|work|working|job|shift|company|college|class(?:es)?|exam|course|notice|joining|join|interview|current|home|ghar|lunch|dinner|train|bus|flight|start|starts|end|ends|open|opens|close|closes|finish|finishes|leave|leaving|reach|khatam|shuru|chhut\w*|wake|sleep|get up|off|holidays?|birthday|born|graduat\w*|did|was|were|last)\b/;

/** Behind "till 6 / done by 6" the call can come; behind "an exam at 3" nobody knows when. */
const OVER_AT = /\b(?:till|until|by|before|tak|over|ends?|finish\w*|free|done|khatam|khtm|off|home|ghar|leave|close[sd]?)\b/;
/** "Sorry 6", "no wait, 6 pm", "nahi 6": another time in place of the one just named. */
const RATHER = /^(?:(?:no|nahi|sorry|oops|actually|wait|matlab|i mean|make that|typo) )+(?=\S)/;

const NUMBER = /^\d{1,2}(?::\d{2})?$/;
const DAY = /^(?:today|tomorrow|aaj|kal|parso|tonight|(?:sun|mon|tues?|wed(?:nes)?|thu(?:rs?)?|fri|sat(?:ur)?)(?:day)?|itwar|somwar|mangalwar|budhwar|guruwar|shukrawar|shaniwar)$/;
const PART = /^(?:morning|afternoon|evening|night|tonight|subah|dopahar|shaam|raat)$/;
const MONTH = /^(?:jan(?:uary)?|feb(?:ruary)?|mar(?:ch)?|apr(?:il)?|june?|july?|aug(?:ust)?|sept?(?:ember)?|oct(?:ober)?|nov(?:ember)?|dec(?:ember)?)$/;
const UNIT = /^(?:min|hour|ghante|days?|din)$/;
const HOUR_WORD = /^(?:one|two|three|four|five|six|seven|eight|nine|ten|eleven|twelve|ek|do|teen|char|chaar|paanch|chhe|saat|aath|nau|das|gyarah|barah|half|saadhe|sawa|paune|dedh|dhai)$/;

/** A number with no am, pm or baje is a time only before one of these, or at the end ("is 6 ok", not "5 lpa", "2 seats"). */
const AFTER_NUMBER = /^(?:am|pm|baje|oclock|to|se|and|aur|or|ya|then|instead|rather|please|in|on|at|for|if|ok|okay|fine|good|better|best|possible|works?|suits?|would|will|be|is|can|could|hai|ho|ko|ke|ki|par|pe|tak|baad|kar\w*|rakh\w*|call|sir|maam|maybe|chalega|chalegi|theek|thik|sahi|rahega|kya|free|available|right|hour|ghante|min|days?|din)$/;

const doubted = (line: string): boolean => DOUBT.test(line) || WITH_OTHERS.test(line);

/** One sentence as plain small words; Hindi in Latin letters. */
function wordsOf(sentence: string): string[] {
  const s = sentence.normalize('NFKC').toLowerCase()
    .replace(/[०-९]/g, (d) => String(d.charCodeAt(0) - 0x0966))
    .replace(/['`‘’‛ʼ´]/g, '')
    .replace(/(?<![a-z])([ap])\.\s?m\b\.?/g, '$1m')
    .replace(/\bo clock\b/g, 'oclock').replace(/(\d) ?-?ish\b/g, '$1')
    .replace(/\bhalf past (\w+)/g, 'saadhe $1 baje').replace(/\bquarter past (\w+)/g, 'sawa $1 baje').replace(/\bquarter to (\w+)/g, 'paune $1 baje')
    .replace(/\b(?:around |at )?noon\b/g, ' 12 pm ')
    .replace(/(\d)\s*[:.]\s*(\d{2})(?!\d)/g, '$1:$2')
    .replace(/(\d|[ap]m)\s*[-–—]\s*(?=\d)/g, '$1 to ')
    .replace(/[^a-z0-9ऀ-ॿ:]+/g, ' ')
    .replace(/(?<!\d):|:(?!\d)/g, ' ')
    .replace(/(\d)([a-z])/g, '$1 $2').replace(/([a-z])(\d)/g, '$1 $2');
  return s.split(' ').filter((t) => t !== '').map((t) => MORE_HINDI[t] ?? HINDI[t] ?? t)
    // "hr" is an hour only behind a number
    .map((t, i, all) => (t === 'hr' && !/^(?:\d+|an|one|half|ek)$/.test(all[i - 1] ?? '') ? t : Object.hasOwn(SPELLING, t) ? SPELLING[t]! : t));
}

/** Only the words of a time, in their order: what natural-time.ts reads. */
function timeWords(words: readonly string[], moves: boolean): string[] {
  const time = (t: string | undefined): boolean => t !== undefined && (NUMBER.test(t) || DAY.test(t) || PART.test(t));
  const out: string[] = [];
  for (let i = 0; i < words.length; i += 1) {
    const t = words[i]!;
    const next = words[i + 1];
    if (t === 'day' && next === 'after' && words[i + 2] === 'tomorrow') { out.push('day', 'after', 'tomorrow'); i += 2; continue; }
    if ((t === 'after' || t === 'in') && /^an?$/.test(next ?? '') && words[i + 2] === 'hour') { out.push(t, 'one', 'hour'); i += 2; continue; }
    // "from 5 to 6" of a call that is moved: only where it goes to
    if (moves && t === 'from' && NUMBER.test(next ?? '')) { i += 1; while (/^(?:am|pm|baje|oclock)$/.test(words[i + 1] ?? '')) i += 1; continue; }
    // "5 ki jagah 6", "6 instead of 5", "6 rather than 5"
    if ((t === 'instead' && next === 'of') || (t === 'rather' && next === 'than')) { i += 1; while (time(words[i + 1]) || /^(?:am|pm|baje)$/.test(words[i + 1] ?? '')) i += 1; continue; }
    if ((t === 'ki' && next === 'jagah') || (t === 'ke' && next === 'bajaye')) { out.length = 0; i += 1; continue; }
    if (time(t) || /^(?:am|pm|baje|oclock|tomorrow)$/.test(t) || MONTH.test(t)) { out.push(t); continue; }
    if (HOUR_WORD.test(t) && (/^(?:baje|am|pm|oclock|hour|ghante)$/.test(next ?? '') || /^(?:saadhe|sawa|paune)$/.test(out[out.length - 1] ?? '') || (/^(?:saadhe|sawa|paune)$/.test(t) && next !== undefined))) { out.push(t); continue; }
    if (UNIT.test(t) && /\d$|^(?:one|two|three|four|five|ek|do|teen|half|aadhe|dedh|dhai)$/.test(words[i - 1] ?? '')) { out.push(t); continue; }
    if ((t === 'after' || t === 'before' || t === 'by' || t === 'till' || t === 'until' || t === 'between' || t === 'in') && (time(next) || HOUR_WORD.test(next ?? ''))) { out.push(t === 'in' && PART.test(next ?? '') ? 'at' : t); continue; }
    if (t === 'baad' || t === 'pehle' || t === 'beech' || t === 'tak' || t === 'later') { if (out.length > 0) out.push(t); continue; }
    if ((t === 'to' || t === 'se' || t === 'and' || t === 'aur' || t === 'or' || t === 'ya') && NUMBER.test(next ?? '') && /^(?:am|pm|baje|\d{1,2}(?::\d{2})?)$/.test(out[out.length - 1] ?? '')) out.push(t);
  }
  return out;
}

const PARTS_AT = /[,;]|\b(?:but|lekin|so)\b|\band(?= when\b)|\b(?:and|aur)(?= (?:please |then |phir )?(?:(?:call|phone|ring) me|make it|\d{1,2} baje (?:call|phone))\b)|(?<!\b(?:when|time) )\b(?=(?:can|could|will) (?:you|we|u)\b|(?:how|what) about\b|please call\b|kya\b)/i;

type Found = { when: CallTimeAsked['when']; day: boolean; sure: boolean; out?: true };

/**
 * One sentence, or a part of one. `about`: the talk is about the call (true), about the job (false), or neither. `job`:
 * the job was spoken of in this turn, so a lone "9 to 6?" is no call time.
 */
function readPart(words: readonly string[], question: boolean, about: boolean | null, job: boolean, now: string): Found | null {
  let line = words.join(' ');
  // "shift it to 7", "call shift kar do": moved, not the shift of the job
  line = line.replace(/\bshift (?=(?:it|the call|this|that|kar|karo|kr|to)\b)/g, 'move ').replace(/\b(can|could) (we|you) shift\b/g, '$1 $2 move');
  if (line === '' || doubted(line) || (NOW_CALL.test(line) && !NEGATIVE.test(line))) return null;
  const said = line.split(' ');
  const lone = (t: string, i: number): boolean => {
    const next = said[i + 1];
    return /^\d{1,2}$/.test(t) && next !== undefined && !AFTER_NUMBER.test(next) && !DAY.test(next) && !PART.test(next) && !MONTH.test(next) && !MONTH.test(said[i - 1] ?? '');
  };
  if (said.some(lone)) return null;
  const call = CALL.test(line);
  if (EXCEPT.test(line)) return call || (about === true && WEAK.test(line) && !/\bwork\b/.test(line)) ? { when: null, day: false, sure: call } : null;
  const moves = MOVES.test(line);
  const kept = timeWords(said, moves);
  const hasTime = kept.some((t) => NUMBER.test(t) || DAY.test(t) || PART.test(t) || UNIT.test(t) || HOUR_WORD.test(t));
  const strong = call || ((DOES.test(line) || TRY.test(line) || (moves && MOVES_WHAT.test(line)) || INSTEAD.test(line) || SAME_TIME.test(line)) && about !== false);
  const onlyTime = question && !job && said.every((t) => kept.includes(t));
  // "7 pm would be better", "I am driving. 4 pm?"; "tomorrow?" may only ask when the call they expect comes
  const sure = strong ? !call || TO_US.test(line) || question : /\b(?:better|prefer|only)\b/.test(line) || (onlyTime && kept.some((t) => NUMBER.test(t)));
  if (job && !strong && (kept.includes('to') || kept.includes('se'))) return null;
  if (hasTime && !NEGATIVE.test(line) && (strong || (((WEAK.test(line) && !(/\b(?:fixed|locked|booked)\b/.test(line) && !kept.some((t) => NUMBER.test(t)))) || onlyTime) && about === true))) {
    const wish = readTimeWish(`call ${kept.join(' ')}`, now);
    const day = kept.some((t) => DAY.test(t) || MONTH.test(t));
    // "can we do 10 to 7?": six hours or more are working hours
    if (!call && wish.k === 'win' && NUMBER.test(kept[0]!) && (kept.includes('to') || kept.includes('se')) && Number(wish.to.slice(8, 10)) - Number(wish.from.slice(8, 10)) >= 6) return null;
    if (!call && !moves && wish.k === 'at' && /\b(\d{1,2}) (?:to|se) (?!\1)\d{1,2}\b/.test(line)) return null;
    if (wish.k !== 'none' && wish.k !== 'ask') return { when: wish, day, sure };
    // a time that cannot be read as one: the list, only where the time itself is sure
    return day || kept.some((t) => /^(?:am|pm|baje|\d{1,2}:\d{2})$/.test(t)) ? { when: null, day, sure } : null;
  }
  if (ASKS_WHEN.test(line) && (call || (about === true && DOES.test(line) && !/\bkab tak\b/.test(line)))) return { when: null, day: false, sure: false };
  if (about === false && !call) return null;
  if ((moves && MOVES_WHAT.test(line) && !NEGATIVE.test(line)) || OTHER_TIME.test(line)) return { when: null, day: false, sure: true };
  return null;
}

/** "I'm in office till 6, call me after that": `head` is everything before "after that". Null: not that. */
function afterThat(head: readonly string[], line: string, now: string): Found | null {
  const m = AFTER_THAT.exec(line);
  if (m === null || !CALL.test(line)) return null;
  // who calls whom: "call me after that", not "I call my brother after that"
  const before = [...line.slice(0, m.index).matchAll(new RegExp(CALL.source, 'g'))].at(-1)?.index;
  const own = before === undefined ? line.slice(m.index) : [...line.slice(0, before).split(' ').filter((t) => t !== '').slice(-2), line.slice(before)].join(' ');
  if (doubted(own) || NEGATIVE.test(own)) return null;
  const kept = timeWords([...head, ...line.slice(0, m.index).split(' ')], false)
    .filter((t) => NUMBER.test(t) || DAY.test(t) || PART.test(t) || /^(?:am|pm|baje|oclock)$/.test(t));
  const over = OVER_AT.test([...head, line.slice(0, m.index)].join(' '));
  const wish = over && kept.filter((t) => NUMBER.test(t)).length === 1 ? readTimeWish(`call after ${kept.join(' ')}`, now) : null;
  return wish !== null && wish.k === 'win' ? { when: wish, day: kept.some((t) => DAY.test(t)), sure: true } : { when: null, day: false, sure: true };
}

/** "No wait, I can't at 1" behind "can we do 1?": that time is not asked for any more. */
function refuses(words: readonly string[], when: CallTimeAsked['when'], now: string): boolean {
  const line = words.join(' ');
  if (when?.k !== 'at' || !NEGATIVE.test(line)) return false;
  const kept = timeWords(words, false);
  const wish = readTimeWish(`call ${kept.join(' ')}`, now);
  return wish.k === 'at' && (wish.slot === when.slot || (!kept.some((t) => DAY.test(t)) && wish.slot.slice(8) === when.slot.slice(8)));
}

/** "Sorry 6" behind "can we do 5?". Undefined: not that; null: another time, but not a sure one. */
function corrects(words: readonly string[], now: string): CallTimeAsked['when'] | undefined {
  const line = words.join(' ');
  const m = RATHER.exec(line);
  if (m === null) return undefined;
  const left = line.slice(m[0].length).split(' ').filter((t) => t !== 'at' && t !== 'on');
  if (!left.some((t) => NUMBER.test(t) || DAY.test(t)) || timeWords(left, false).length !== left.length) return undefined;
  const wish = readTimeWish(`call ${left.join(' ')}`, now);
  return wish.k === 'at' && !/\bnahi\b/.test(m[0]) ? wish : null;
}

const T = '\\d{1,2}(?::\\d{2})?(?: (?:am|pm|baje|oclock))*';
const NOT_IT = '(?:nahi|not|wont|cant|cannot|isnt|doesnt|na)';
/** "11 nahi hoga", "11 is not possible", "not 5", "I can't at 11", "11 ke jagah": a time they do not want. Not "after 6 nahi", "9 to 6". */
const OUT = new RegExp(`(?<!\\b(?:after|before|by|till|until|from|to|se|and|aur) )\\b${T} (?:(?:ko|pe|par|mein|is|will|would|to|toh|time) )*${NOT_IT}\\b(?: (?:hoga|hogi|ho|payega|paega|paayega|possible|work|working|be|kar|sakta|sakti|sakte|good|ok|okay|fine|suitable|for me|free|chalega|hai))*`
  + `|\\b(?:i |im |am |we )*${NOT_IT} (?:(?:possible|free|available|do|make|it|at|for|is) )*${T}(?! (?:to|se|baje|am|pm|days?|din)\\b)|\\b${T} k[eia] (?:jagah|badle|bajaye)`);
/** "Call me at 5, not 6", "1 baje na ki 11": the first is the wish (but "5 nahi 6 baje" is six). */
const FIRST_NOT_SECOND = new RegExp(`(?<=\\b${T}(?: please| and| but| only)*) (?:not|(?:na|nahi) ki) (?:at |the )?${T}(?! (?:to|se)\\b)`);
/** What may stand beside the time they want instead: with any other word ("1 baje meeting hai", "6 baje ghar jaunga") it is no wish. */
const BESIDE_WISH = /^(?:kar\w*|do|dijiye|dena|make|set|keep|rakh\w*|call|phone|talk|baat|can|could|you|we|u|lets|let|us|works?|fine|good|better|best|instead|suits?|chalega|theek|thik|sahi|only|bas|maybe|say|try|now|not|and|but|aur|lekin|in|on|after|before|around|about|ke|k|ki|ko|pe|par|baad|jagah|hounga|rahunga|sakt\w+|kya|so|want|i|the|day|kij\w*|lete|lenge|hain|thanks?|convenient|sharp|pakka|confirm\w*|change|book|from)$/;
/** "5 not, 6 please", "5 not 6 baje": which of the two they want is not certain. */
const UNSURE_NOT = /\bnot\s*[,;]|\d\s+not\s+\d+(?::\d{2})?\s*baje/i;
const BESIDE_OUT = /^(?:sorry|sir|mam|maam|madam|ji|please|hi|hello|ok|okay|no|nahi|yes|haan|but|actually|i|im|am|me|main|mein|mera|mere|mujhe|for|at|the|time|baje|am|pm|possible|free|available|busy|hoon|hai|then|that|this|today|tomorrow|aaj|kal|to|toh|its|it|is|will|be|ho|hoga|payega|paega|se)$/;
const NOT_BEHIND = /^(?:nahi|not|wont|cant|cannot|isnt|doesnt|na|ko|pe|mein|time|toh)$/;

/** "Sorry 11 nahi hoga, 1 baje kar do": 1 PM; nothing but a time ruled out, behind a time question of ours: the list. */
function ruledOut(text: string, words: readonly string[], about: boolean | null, open: boolean, now: string): Found | null {
  const line = words.join(' ');
  const first = FIRST_NOT_SECOND.exec(line);
  const m = first ?? OUT.exec(line);
  const other = (t: string, i: number): boolean => {
    const next = words[i + 1];
    return /^\d{1,2}$/.test(t) && next !== undefined && !AFTER_NUMBER.test(next) && !NOT_BEHIND.test(next) && !NUMBER.test(next);
  };
  if (m === null || doubted(line) || (about !== true && !CALL.test(line)) || words.some(other) || /\b(?:days?|din)\b/.test(line)) return null;
  // "11 se pehle nahi, 1 baje karo", "9 to 11 not possible, 4 pm": the "not" belongs to the time in front of it
  const hasNumber = (x: string): boolean => x.split(' ').some((t) => NUMBER.test(t));
  if (first === null && !/^ ?\d/.test(m[0]) && hasNumber(line.slice(0, m.index))) return null;
  // "5 not, 6 please", "5 not 6 or 7"
  if (first !== null && (UNSURE_NOT.test(text) || hasNumber(line.slice(first.index + first[0].length)))) return null;
  const left = `${line.slice(0, m.index)} ${line.slice(m.index + m[0].length)}`.split(' ').filter((t) => t !== '');
  const kept = timeWords(left, false);
  if (kept.some((t) => NUMBER.test(t))) {
    if (!left.every((t) => kept.includes(t) || (t !== 'busy' && BESIDE_OUT.test(t)) || BESIDE_WISH.test(t))) return open ? { when: null, day: false, sure: true } : null;
    const wish = NEGATIVE.test(left.join(' ').replace(/^(?:no|nahi) /, '')) ? null : readTimeWish(`call ${kept.join(' ')}`, now);
    return wish !== null && (wish.k === 'at' || wish.k === 'win') ? { when: wish, day: kept.some((t) => DAY.test(t) || MONTH.test(t)), sure: true } : open ? { when: null, day: false, sure: true } : null;
  }
  // only a time ruled out: nothing else may stand there ("the call at 5 is not needed" takes the call back)
  return open && kept.length === 0 && left.every((t) => BESIDE_OUT.test(t)) ? { when: null, day: false, sure: true, out: true } : null;
}

/** Does one of these later messages take the time back? */
export function takenBack(later: readonly string[], when: CallTimeAsked['when'], nowIso: string): boolean {
  try {
    return later.some((t) => sentences(t).some(({ s }) => s.split(PARTS_AT).some((x) => refuses(wordsOf(x), when, nowIso) || corrects(wordsOf(x), nowIso) !== undefined)));
  } catch {
    return false;
  }
}

/** Her last message ends in a question for a time that has nothing to do with the call. */
export function asksOtherTime(hers: string | null): boolean {
  const last = hers === null ? undefined : sentences(hers).at(-1);
  const line = last?.q === true ? wordsOf(last.s).join(' ') : '';
  return ASKS_TIME.test(line) && OTHER_SUBJECT.test(line) && !ASKS_CALL.test(line);
}

const sentences = (text: string): Array<{ s: string; q: boolean }> => text
  .replace(/\b([ap])\.\s?m\b\.?/gi, '$1m').replace(/(\d)\.(\d{2})(?!\d)/g, '$1:$2')
  .split(/(?<=[?!।\n])|(?<=\.)(?=\s|$)/).map((s) => ({ s: s.trim(), q: /[?？]/.test(s) })).filter((x) => /[\p{L}\p{N}]/u.test(x.s));

/**
 * What the unanswered messages ask about the time of the call; null when they ask nothing about it. The newest readable
 * time counts. `before` is her last message: it says what "is 6 ok?" is about. `open`: a time question or a list of ours
 * is just above.
 */
export function callTimeAsked(messages: readonly string[], before: string | null, nowIso: string, open = false): CallTimeAsked | null {
  try {
    const hers = before === null ? '' : before.toLowerCase();
    let about: boolean | null = asksOtherTime(before) ? false : before === null || ABOUT_CALL.test(hers) ? true : ABOUT_JOB.test(hers) ? false : open ? true : null;
    let job = false;
    let time = null as Found | null;
    let list: Found | null = null;
    const rest: string[] = [];
    let head: string[] = [];
    for (const text of messages) {
      if (typeof text !== 'string') continue;
      for (const { s, q } of sentences(text)) {
        const words = wordsOf(s);
        const doubt = doubted(words.join(' '));
        if (CALL.test(words.join(' ')) && !doubt) about = true;
        if (time !== null && refuses(words, time.when, nowIso)) {
          time = null;
          list = { when: null, day: false, sure: true };
        }
        const earlier = time as Found | null;
        const other: CallTimeAsked['when'] | undefined = earlier === null ? undefined : corrects(words, nowIso);
        if (earlier !== null && other !== undefined) {
          list = { when: null, day: false, sure: true };
          time = other === null ? null : { when: other, day: earlier.day, sure: true };
          continue;
        }
        const later = afterThat(head, words.join(' '), nowIso);
        head = words;
        let found = later ?? readPart(words, q, about, job, nowIso);
        if (later === null && (found === null || found.when === null)) {
          // "5 won't work, can we do 6:30?", "in a meeting now, can you call at 4": the part that can be read. Beside
          // words about something else only a clear request for the call counts
          const parts = s.split(PARTS_AT).filter((x) => /[\p{L}\p{N}]/u.test(x));
          for (let i = parts.length - 1; i >= 0 && parts.length > 1; i -= 1) {
            let own = readPart(wordsOf(parts[i]!), q, doubt ? null : about, job || doubt, nowIso);
            if (own === null || (own.when === null && found !== null)) continue;
            if (parts.slice(i + 1).some((x) => refuses(wordsOf(x), own!.when, nowIso)) || corrects(wordsOf(parts.slice(i + 1).join(' ')), nowIso) !== undefined) own = { when: null, day: false, sure: true };
            if (doubt) rest.push(parts.filter((_, j) => j !== i).join(' '));
            found = own;
            if (own.when !== null) break;
          }
        }
        if (found === null || found.when === null) found = ruledOut(s, words, about, open, nowIso) ?? found;
        job ||= doubt;
        if (found === null) rest.push(s);
        else if (found.when !== null) time = found;
        else list = found;
      }
    }
    const got = time ?? (list?.out === true && messages.some((t) => /\bcancel/i.test(t)) ? null : list);
    return got === null ? null : { ...got, rest };
  } catch {
    return null;
  }
}

// ── What the chat worker does with it ──────────────────────────────────────────────────────────────────────────────

/** Her last fixed text asks something that is not about a time, or a press has a call on its way: that comes first, as before. */
const OTHER_QUESTION = /^(?:confirm_no|confirm_stop|lexy_|nat_role|tap_calling|tap_soon)/;
/** "I'll call you soon", "I'll call you tomorrow": they have asked for the call. */
const COMING = /^(?:yes_|late_yes|tap_(?:calling|soon|out_of_hours|tomorrow))/;
const LIST_CODE = /^bklist[xghf]?_(\d{8})_/;
/** Beside a time after "I'll call you soon": "Not now, 6 pm is fine", "I am in a meeting, 4 pm is ok". */
const NOT_NOW = /\bnot (?:right )?now\b|\babhi (?:nahi|busy)\b|\b(?:busy|driving|in a meeting)\b/i;
const SAME_TIME = /\b(?:same|usi|isi) (?:time|timing|slot|samay|waqt)\b/i;
const TOMORROW_CODE = /^(?:already_|tap_)?tomorrow/;
const TIME_CODE = /^(?:bkask|bkok|bkmoved|bkhave)_(\d{12})$/;

interface Said { from: string; kind?: string; code?: string | null; text?: string | null }

/**
 * May this turn be answered with a time question? `chat` is the claimed history. Never behind a press or another open
 * question of ours; the same list is not sent twice on one day to somebody who names no new time; and the time that is
 * asked or booked in her last message is not a new one. "7 instead?" straight after a question for Wednesday means
 * Wednesday.
 */
export function callTimeAnswer(chat: readonly Said[], asked: CallTimeAsked, nowIso: string): CallTimeAsked | null {
  let i = chat.length - 1;
  for (; i >= 0 && chat[i]!.from === 'candidate'; i -= 1) if (chat[i]!.kind === 'button') return null;
  if (i === chat.length - 1) return null;
  const code = chat[i]?.code ?? '';
  if (OTHER_QUESTION.test(code)) return null;
  // D3-6: the call they asked for is on its way. Only a clear wish for another time may hold it
  let j = i;
  while (j >= 0 && (chat[j]!.from === 'candidate' || (chat[j]!.code ?? 'chat') === 'chat')) j -= 1;
  if (j >= 0 && COMING.test(chat[j]!.code!) && !asked.sure && !(asked.when !== null && chat.slice(i + 1).some((m) => NOT_NOW.test(m.text ?? '')))) return null;
  if (asked.when === null) {
    const today = slotOf(new Date(nowIso)).slice(0, 8);
    // the time we ask for is the one they rule out: never that question again
    return !(asked.out === true && TIME_CODE.test(code)) && chat.some((m) => LIST_CODE.exec(m.code ?? '')?.[1] === today) ? null : asked;
  }
  // "Perfect, 5 PM works", "ok, tomorrow" under the line that says so: not new. "5 PM is fixed, right?" gets its answer
  const asks = chat.slice(i + 1).some((m) => /[?？]|\bright\b/i.test(m.text ?? ''));
  const next = slotOf(new Date(Date.parse(nowIso) + 86_400_000)).slice(0, 8);
  if (TOMORROW_CODE.test(code) && !asks && asked.when.k === 'win' && asked.when.from === `${next}0900` && asked.when.to === `${next}2100`) return null;
  const named = TIME_CODE.exec(code)?.[1];
  // "Thursday is better, same time": that day, at the hour of our question or of the booked call
  if (named !== undefined && asked.when.k === 'win' && asked.when.from.endsWith('0900') && asked.when.to.endsWith('2100') && chat.slice(i + 1).some((m) => SAME_TIME.test(m.text ?? ''))) {
    return { ...asked, when: { k: 'at', slot: asked.when.from.slice(0, 8) + named.slice(8) } };
  }
  if (named === undefined || asked.when.k !== 'at') return asked;
  let slot = asked.when.slot;
  if (!asked.day && named.slice(0, 8) > slot.slice(0, 8)) slot = named.slice(0, 8) + slot.slice(8);
  return slot === named && (code.startsWith('bkask') || !asks) ? null : { ...asked, when: { ...asked.when, slot } };
}

/** In front of the list: only what answers something else. Nothing about a call, a button, a day or a promise. */
const NOT_BESIDE = /\b(?:call\w*|phone|ring\w*|tap\w*|press\w*|button\w*|slots?|book\w*|schedul\w*|confirm\w*|today|tomorrow|tonight|aaj|kal|later|soon|shortly|abhi|will get|get back|let you know|reach you|choose|pick|free)\b|कॉल|फोन|टैप|बटन|आज|कल|अभी|\*/i;
const CLOCK_TIME = /\d\s*(?::\d{2}\s*)?(?:am|pm|baje|बजे)|\bo'?clock\b/i;
const JOB_TIME = /\b(?:shift|office|working|work|role|job|timings?|hours|monday|friday|saturday|sunday)\b|शिफ्ट|ऑफिस/i;
export function wordsBeside(text: string, sentencesOf: (t: string) => string[], max: number): string | null {
  let out = '';
  for (const raw of sentencesOf(text.replace(/\s+/g, ' ').trim())) {
    const s = raw.trim();
    if (s === '' || s.endsWith('?') || NOT_BESIDE.test(s) || (CLOCK_TIME.test(s) && !JOB_TIME.test(s))) continue;
    if (out.length + 1 + s.length > max) break;
    out = out === '' ? s : `${out} ${s}`;
  }
  return out === '' ? null : out;
}
