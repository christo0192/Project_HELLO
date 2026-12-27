/**
 * whatsapp/small-talk.ts: honest small talk, both bots (rulings N106 to N108).
 *
 *  - N107, every chat, no switch: she never claims a human life (a meal, sleep, family, home, age, health, travel, a past).
 *    Such a sentence goes and the rest of her words stays (N126: "did you eat lunch?" does not ask what she is). The approved AI
 *    line goes only when nothing is left, or when they ask that, too.
 *  - N106, natural chat: her own "I'm an AI" stays when they mean HER, also without the word ("do you ever sleep?", "send
 *    me a selfie", "you reply too fast"). In a turn about the job, pay or time it goes, as before.
 *  - N108: when a cut leaves only an offer where an answer stood, the turn is a "no detail" one, which staff see.
 *
 * No new words for candidates. Never throws, no model, no network, never logs.
 */
import { isAiQuestion, ledText, plainOf, saysAiPlainly, type AiTurn } from './ai-answer.js';
import { mayAskWhoSheIs, saysSheIsAi, withoutAiLine } from './natural-manners.js';

/** Devanagari words of a life in the Latin words of the patterns; ai-answer.ts knows the rest. */
const LIFE_LATIN: ReadonlyMap<string, string> = new Map(Object.entries({
  'आप': 'aap', 'आपने': 'aapne', 'आपका': 'aapka', 'आपकी': 'aapki', 'आपके': 'aapke', 'आपको': 'aapko', 'तुम': 'tum', 'तुमने': 'tumne', 'तुम्हारी': 'tumhari', 'तुम्हारा': 'tumhara', 'मैंने': 'maine', 'अपनी': 'apni', 'अपना': 'apna',
  'खाना': 'khana', 'खाया': 'khaya', 'खा': 'kha', 'खाती': 'khati', 'पी': 'pi', 'पीती': 'piti', 'चाय': 'chai', 'कॉफी': 'coffee', 'कॉफ़ी': 'coffee', 'नाश्ता': 'nashta', 'लंच': 'lunch', 'डिनर': 'dinner', 'लिया': 'liya', 'ली': 'li', 'लीजिए': 'lijiye',
  'गया': 'gaya', 'गई': 'gayi', 'गयी': 'gayi', 'थी': 'thi', 'बाद': 'baad', 'मिलता': 'milta', 'रहती': 'rehti', 'रहता': 'rehta', 'रहते': 'rehte', 'रहने': 'rehne', 'शादी': 'shaadi', 'शादीशुदा': 'married', 'पति': 'pati', 'पत्नी': 'patni', 'बेटा': 'beta', 'बेटी': 'beti',
  'बच्चे': 'bachche', 'परिवार': 'family', 'घर': 'ghar', 'गाँव': 'gaon', 'गांव': 'gaon', 'शहर': 'shehar', 'उम्र': 'umar', 'साल': 'saal', 'नींद': 'neend', 'सो': 'so', 'सोती': 'soti', 'सोते': 'sote', 'थकी': 'thaki', 'थक': 'thak', 'थकती': 'thakti', 'थकते': 'thakte', 'भूख': 'bhook',
  'आ': 'aa', 'तबीयत': 'tabiyat', 'तबियत': 'tabiyat', 'बुखार': 'bukhar', 'छुट्टी': 'chutti', 'ऑफिस': 'office', 'बैठी': 'baithi', 'बैठती': 'baithti', 'बैठे': 'baithe', 'फोटो': 'photo', 'फ़ोटो': 'photo', 'आवाज': 'awaaz', 'आवाज़': 'awaaz', 'जल्दी': 'jaldi', 'बनाया': 'banaya', 'किसने': 'kisne',
  'अभी': 'abhi', 'जानकारी': 'jaankari', 'जवाब': 'jawab', 'सकती': 'sakti', 'सकता': 'sakta', 'बता': 'bata', 'बताइए': 'bataiye', 'कितने': 'kitne', 'काम': 'kaam', 'पढ़ाई': 'padhai', 'पढ़ी': 'padhi', 'कब': 'kab', 'रात': 'raat', 'ज़रूरत': 'zaroorat', 'जरूरत': 'zaroorat', 'लगती': 'lagti', 'कहाँ': 'kahan', 'कहां': 'kahan',
}).map(([k, v]) => [k.normalize('NFC'), v]));
const SPELL: readonly [RegExp, string][] = [
  [/\bshadi\b/g, 'shaadi'], [/\bumra?\b/g, 'umar'], [/\bchh?utt?i\b/g, 'chutti'], [/\bkhaana\b/g, 'khana'], [/\brah(?=t[aie]\b)/g, 'reh'], [/\bbacch?|\bbach(?=e\b|o\b)/g, 'bachch'],
  [/\bbh(?:oo|u)kh\b/g, 'bhook'], [/\ba+wa+z\b/g, 'awaaz'], [/\bkaha\b/g, 'kahan'],
];
/** The text in plain small Latin words, as ai-answer.ts reads it. */
function lifeOf(text: string): string {
  const latin = text.normalize('NFC').split(/(\s+|[.,;:!?।]+)/).map((w) => LIFE_LATIN.get(w) ?? w).join('');
  return SPELL.reduce((t, [re, to]) => t.replace(re, to), plainOf(latin));
}

const W = String.raw`[^\s.,;:!?।]+`;
const MEAL = String.raw`(?:lunch|dinner|breakfast|brunch|supper|meals?|food|snacks?|tea|coffee|chai|khana|nashta|biryani|pizza)\b`;
const KIN = String.raw`(?:husband|wife|sons?|daughters?|kids?|children|child|baby|mother|father|mom|mum|dad|parents?|brothers?|sisters?|family|boyfriend|girlfriend|fianc\w*|in laws|dogs?|cats?|pets?)\b`;
const KIN_HI = String.raw`(?:shaadi|pati|patni|husband|wife|beta|beti|bachch\w*|family|maa|papa|mummy|bhai|behen|kids|boyfriend|girlfriend)\b`;
const STUDY = String.raw`(?:mba|bba|bca|[bm](?: \. | )?(?:tech|com|sc|a)|college|school|degree|graduation|commerce|engineering|university)\b`;
const ILL = String.raw`(?:fever|headache|cold|cough|flu|migraine|bukhar|sardi|khansi)\b`;

/** She has no such thing, never does it or needs none: true. "Not yet" and "haven't" are claims all the same. */
const NONE_OF_IT = new RegExp([
  String.raw`\b(?:do|does|can|could|will|would) not\b|\bnever\b|\bno need\b|\b(?:is|are) not (?:part|a thing|for me|something)\b|\bi was not born\b|\bi have no\b|\bnot for me\b|\bno ${W}(?: ${W}){0,3} (?:for me|needed|here|on my side)\b`,
  String.raw`\b(?:zaroorat|koi|kuch) (?:${W} ){0,3}?nahi\b|\bnahi (?:hot[iae]|lagt[iae]|chahiye|sot[iae]|khat[iae]|pit[iae]|thakt[iae])\b|\b(?:sot[iae]|khat[iae]|pit[iae]|thakt[iae]|umar|family|ghar|neend|thak) nahi\b`,
].join('|'), 'u');
const NOT_YET = /\bnot (?:yet|married|had|eaten|slept)\b/u;

/** Said of herself, whatever was asked. */
const LIFE = new RegExp([
  // meals, sleep, rest, health
  String.raw`\bi (?:(?!can |could |will |would |you )${W} ){0,3}?(?:had|ate|eat|eaten|drank|drink|skipped|finished|having|eating|drinking|love|like) (?:(?!you|your )${W} ){0,4}?${MEAL}|^(?:just |already )?(?:had|finished|ate) (?:my )?${MEAL}|\bmy ${MEAL}`,
  String.raw`\bi (?:have|had) not (?:${W} )?(?:eaten|slept|had)\b|\bi (?:have )?(?:already |just )?(?:ate|eaten)\b|\bi (?:was|am) (?:at|on|out for|off for|going for) (?:my |a )?(?:${MEAL}|break\b)`,
  String.raw`\bi (?:(?!can |could |do |will |would )${W} ){0,3}?(?:slept|sleep|sleeping|asleep|napped|nap|woke)\b|\b(?:off|going) to bed\b|\bi (?:do |did |also |just ){0,2}(?:get|got|took|take|had) (?:(?!your |you )${W} ){0,3}?(?:rest|break|nap|leave|day off)\b`,
  String.raw`\bi (?:am|was|feel|felt|got|have been) (?:(?!not |sorry |glad )${W} ){0,3}?(?:tired|exhausted|sleepy|hungry|thirsty|sick|ill|unwell)\b|\bi (?:have|had|got|caught) (?:(?!noted |your |told )${W} ){0,3}?${ILL}`,
  // where she is, travel
  String.raw`\bi (?:was|am|have been) (?:${W} ){0,2}?(?:on (?:leave|vacation|holiday|my way|the way)|travell?ing|driving|commuting|out of (?:town|station)|in (?:a|another) (?:meeting|cab|metro|train|bus)|in traffic|sitting|at home|at my|at work|in (?:the |our )?(?:${W} )?office|at the office|working from|in bed)\b`,
  String.raw`\bi (?:just |also )?(?:went|watched|cooked|partied|shopped)\b|\bmy (?:weekend|holiday|vacation|trip|day off)\b|\bi (?:${W} )?(?:live|reside|stay|grew up|moved) (?:in|near|with|at|to|up)\b|\bi (?:was born|come from|belong to)\b|\bi (?:work|worked) from\b`,
  String.raw`\bi am (?:originally |also |actually )?from (?!interview\b|the\b|our\b|a\b|your\b|hiring\b|christy|lexy)${W}`,
  // family, age, body, past
  String.raw`\bmy (?:${W} )?${KIN}|\bi (?:have|had|got) (?:(?:a|an|one|two|three|many|my|no|small|little|young|elder|younger) ){1,3}${KIN}|\bi am (?:not |still |happily |also ){0,2}(?:married|single|engaged|divorced|a (?:mother|mom|wife))\b`,
  String.raw`\bmy (?:own )?(?:home|house|hometown|village|flat|room|desk|college|school|degree|birthday|age is|hobby|hobbies|body|hair|health|childhood)\b`,
  String.raw`\bi am (?:only |just |around |about )?(?:[1-6][0-9]|(?:twenty|thirty|forty)(?: ${W})?)(?:(?: years?| yrs?)(?: old)?)? ?(?:[.!।]|$)|\bi turned\b`,
  String.raw`\bi (?:also |have ){0,2}(?:did|completed|finished|done|passed|pursued|studied) (?:${W} ){0,3}?(?:${STUDY}|in\b)|\bi graduated\b|\bi (?:also |just )?joined (?:the |this |here|interview|in |as |last )|\bi (?:also )?started (?:here|working|as )`,
  String.raw`\bi have (?:been (?:${W} ){0,2}?(?:working|with (?:the|this|interview)|part of|here for|here since)|worked)\b`,
  // Hinglish, and Hindi in the same words
  String.raw`\b(?:main|maine|mujhe) (?:(?!aap)${W} ){0,3}?${MEAL} (?:(?!aap|ke )${W} ){0,2}?(?:kha|khaya|khati|kar|pi|pee|piya|piti|par|pe|liya)\b|${MEAL} (?:(?!aap|ke |milt)${W} ){0,2}?(?:kiya|khaya|liya|kar liya|piya|pi li|ho gay[ai]|(?:kha|pi) rahi hoon)(?: ${W})? ?(?:maine)? ?(?:[.!।]|$)`,
  String.raw`\bmain (?:(?!aap)${W} ){0,4}?(?:so (?:rahi|gayi)|soti|sota|soyi|jaag rahi|uthi|thak|thaki|thakti)\b|\bmujhe (?:${W} ){0,3}?(?:neend|bhook|pyaas|${ILL})`,
  String.raw`\bmain (?:(?!aap)${W} ){0,3}?(?:ghar|office|desk|bahar|market|raste|chutti|leave|meeting|weekend|gaon|${MEAL}) (?:${W} ){0,3}?(?:gayi|gaya|thi|tha|baithi|baitha|baithti|hoon)\b`,
  String.raw`\bmain (?:${W} ){0,4}?(?:rehti|rehta)\b|\bmain (?:${W} ){0,2}?(?!kickstart|team|company|taraf|yahan|online|whatsapp)${W} se hoon\b`,
  String.raw`\bmer[aie] (?:(?!aap)${W} ){0,2}?(?:${KIN_HI}|(?:ghar|gaon|tabiyat|umar|age|weekend|birthday|college|hometown)\b)|\bmain (?:${W} ){0,3}?saal (?:ki|ka|ke) (?:hoon|ho)\b|\bmain (?:${W} ){0,4}?saal se\b|\bmaine (?:${W} ){0,3}?${STUDY}`,
].join('|'), 'u');

/** One sentence in which she says of herself that she lives as a person does. Clause by clause: "I don't eat, but I slept well" is one. */
export function claimsLife(sentence: string): boolean {
  return lifeOf(sentence).split(/ [,;:] | (?:but|lekin) /u).some((c) => LIFE.test(c) && (NOT_YET.test(c) || !NONE_OF_IT.test(c)));
}

// ── What they ask ─────────────────────────────────────────────────────────────────────────────────────────────────

const YOU = String.raw`(?:you|your|yours|yourself|aap|aapne|aapka|aapki|aapke|aapko|tum|tumne|tumhe|tumhara|tumhari|tumhare|tu|tune|christy|lexy)\b`;
const LIFE_WORD = String.raw`(?:sleep\w*|slept|eat|ate|eaten|eating|${MEAL}|tired|hungry|lonely|married|single|${KIN}|age|birthday|hobby|hobbies|born|live in|hometown|weekend|vacation|holiday|college|studied|khaya|kha|soti|sota|sote|neend|jaag\w*|thak\w*|bhook|umar|shaadi|pati|patni|bachch\w*|reht[iae]|rehne|ghar|gaon|shehar|chutti|tabiyat|old)\b`;
/** Of the job, the company or themselves, though "you" and a word of life are in it: "do you give lunch?", "can I apply if I am married?" */
const OF_THE_JOB = /\b(?:free|paise|paid|canteen|cost|charge)\b|\b(?:do|will|does|did) (?:you|company|office)(?: (?:guys|people|all))? (?:have|give|provide|offer|serve|pay|allow|hire|accept|take|need|require|want|cover)\b(?! (?:a |any )?(?:family|kids|boyfriend|girlfriend|husband|wife|pets?|dogs?)\b)|\b(?:office|job|role|company|shift|training|interview|salary|insurance|policy|candidates?|freshers?|resume|cv|milta|milega|milti|milegi|provide\w*|allowed|required|criteria|limit|eligib\w*|calling|call|number|should i|can i|do i|will i|could i|i am|main|mera|meri|mujhe|my)\b/u;
const ASKS_LIFE = new RegExp([
  String.raw`\b${YOU}[^.?!।]{0,40}?\b${LIFE_WORD}|\b${LIFE_WORD}[^.?!।]{0,25}?\b${YOU}`,
  String.raw`\b${LIFE_WORD}[^.?!।]{0,25}?\b(?:lete|karte|khate|pite|sote|rehte|gaye) (?:bhi )?ho\b`,
  String.raw`^(?:(?:hi|hello|hey|and|so|aur|christy|lexy) ?,? ?)*(?:had |have )?(?:your )?${MEAL}(?: ${W}){0,5} ?\?? ?$`,
  String.raw`\b(?:where|kahan|kidhar) (?:${W} ){0,3}?(?:sitting|from|live|baith\w*|reht[iae]|ho|hain)\b|\bkitne (?:saal|ghante) (?:${W} ){0,3}?(?:so\w*)\b|\bhow (?:was|is) your (?:day|weekend|sunday)\b`,
].join('|'), 'u');
/** Of her own past and place, though the company or the office is in it. */
const HER_PAST = new RegExp([
  String.raw`\b(?:what|where|which ${W}) (?:did|do|have) you (?:study|studied|graduate\w*)\b|\bhow long (?:have you (?:been )?|are you |you are )(?:${W} )?(?:work\w*|here|with|in this)\b|\b(?:when|since when) (?:did|have) you (?:join\w*|start\w*|work\w*|been)\b`,
  String.raw`\b(?:aap|tum) (?:${W} ){0,3}?(?:kitne (?:saal|din|time|mahine)|kab) se\b[^.?!।]{0,40}?\b(?:kaam|yahan?|ho|hain)\b|\b(?:aap|tum) (?:${W} ){0,3}?(?:kahan|kidhar) (?:${W} ){0,2}?(?:baith\w*|padh\w*)\b|\b(?:aapne|tumne) (?:${W} ){0,3}?(?:padh\w*|kab join)\b`,
].join('|'), 'u');
/** They ask how she lives: then a short "Not yet, soon" is a claim, too. */
export function asksHerLife(text: string): boolean {
  const s = lifeOf(text);
  return HER_PAST.test(s) || (ASKS_LIFE.test(s) && !OF_THE_JOB.test(s));
}

/** Other signs that they mean HER: her speed, face, voice, maker, feelings, the way she writes, the hour. */
const MEANS_HER = new RegExp([
  String.raw`\b(?:repl\w+|respon\w+|answer\w*|typ(?:e|ing)|jawab|messag\w+)\b[^.?!।]{0,30}\b(?:fast|quick\w*|instant\w*|jaldi|seconds?|immediately|turant)\b|\b(?:fast|quick\w*|instant\w*|jaldi|turant)\b[^.?!।]{0,20}\b(?:repl\w+|respon\w+|answer\w*|jawab)\b`,
  String.raw`\b(?:selfie|voice (?:note|message)|your (?:${W} )?(?:photo|pics?|picture|face|voice|camera|video|real name)|(?:apni|apna|aapki|tumhari) (?:${W} )?(?:photo|pic|awaaz|video)|really you)\b`,
  String.raw`\b${YOU}[^.?!।]{0,25}\b(?:feel\w*|emotions?|heart|soul|brain|dimag|dil|alive|conscious|for fun|angry|friends?|dost|bored|like your job|get paid|languages)\b|\blanguages (?:can|do) you\b|\b(?:can|will) we be friends\b|\blove you\b`,
  String.raw`\b(?:made|created|built|trained|programmed|designed|banaya|develop\w*)\b[^.?!।]{0,20}\b${YOU}|\b${YOU}[^.?!।]{0,25}\b(?:made|created|built|trained|programmed|banaya)\b`,
  String.raw`\bhow many (?:people|candidates|others|chats) are you (?:chat|talk|speak|handl)\w*\b|\bkitne logon? se (?:${W} ){0,2}?(?:baat|chat)\b|\b(?:hr|recruiter) se (?:hi )?(?:baat|chat) (?:${W} ){0,2}?(?:rahi|raha|rahe)\b|\bam i (?:talking|speaking|chatting) (?:to|with) (?:the )?(?:hr|recruiter)\b`,
  String.raw`\b(?:copy ?paste|canned|scripted|pre ?written|ready ?made|rata hua)\b|\btalking to (?:a |the )?(?:wall|myself|nobody|no one|someone|anyone)\b|\b(?:nobody|no one|anyone|anybody|koi) (?:is |hai )?(?:there|reading|reads|padh\w*|wahan|udhar)\b|\bsitting there\b`,
  String.raw`\b${YOU}[^.?!।]{0,20}\b(?:male|female|boy|girl|ladka|ladki|man|woman|lady|gender)\b|\bdo you (?:ever|even)\b|\byou never\b|\b(?:raat|night|2 am|3 am|midnight)\b[^.?!।]{0,30}\b(?:repl\w+|jaag\w*|awake|online)\b`,
].join('|'), 'u');
const OWN_THINGS = /\b(?:my|mera|meri|apna) (?:photo|pic|resume|cv|video)\b|\b(?:photo|video) (?:with|on|in) (?:my |the )?(?:resume|cv|form)\b/u;

/** N106: do they mean her, and not the job? Their words decide, never hers. */
export function meansHer(unanswered: readonly string[]): boolean {
  return mayAskWhoSheIs(unanswered) || unanswered.some((t) => {
    const s = lifeOf(t);
    return asksHerLife(t) || (MEANS_HER.test(s) && !OWN_THINGS.test(s));
  });
}

// ── What is left after a cut (N108) ──────────────────────────────────────────────────────────────────────────────

/** An offer, a thank-you, a laugh: good beside an answer, none by itself. */
const OFFER = /\b(?:tell you more|know more|help with|if (?:that|it) helps|if you would like|any(?:thing| questions?)? (?:else|about)|ask me|just ask|happy to|glad to|let me know|(?:jaanna|poochh?na|baat) (?:\S+ ){0,2}?(?:chahte|chahein|ho|hai)|bata sakt[ia]|bataiye|poochh?iye)\b/u;
const COURTESY = /^(?:(?:ha|haha|hehe|aww?|oh|hi|hello|thanks|thank you|that is|thats|kind|sweet|nice|of you|to ask|for asking|for confirming|for letting me know|for sharing|poochne ke liye|perfect|no problem|at all|got it|understood|noted|theek hai|bilkul|samajh gayi|shukriya|dhanyavaad|good question|fair question|great question|sorry|haan|ji|yes|no|nahi|ok|okay|great|sure|,|\.|!) ?)+$/u;
export function answersNothing(text: string, sentencesOf: (t: string) => string[]): boolean {
  return sentencesOf(text.trim()).every((s) => { const p = lifeOf(s); return COURTESY.test(p) || OFFER.test(p); });
}

/**
 * N106 and N108, natural chat: her words when she says that she is an AI. They mean her: untouched. Otherwise without it;
 * null when what is left answers nothing they asked, so the turn is a "no detail" one.
 */
export function aiMention(text: string, turn: Pick<AiTurn, 'unanswered' | 'asks' | 'sentencesOf'>): string | null {
  if (text.trim() === '' || !saysSheIsAi(text) || meansHer(turn.unanswered)) return text;
  const words = withoutAiLine(text, turn.sentencesOf);
  if (words === null || words === text) return words;
  return turn.unanswered.some((t) => turn.asks(t)) && answersNothing(words, turn.sentencesOf) ? null : words;
}

// ── No human life (N107) ─────────────────────────────────────────────────────────────────────────────────────────

/** Words that turn the question away, or are about the job: no claim, however short. */
const NO_CLAIM = /\b(?:i can|i will|i would|i do not|can not|ask me|happy to|glad to|let me|aapko|sakt[ia]|bataiye|poochh?iye|personal|private|detail|share|answer|jaankari|jawab|sawaal|help|role|job|kaam|call|interview|company|shifts?|salary|training|office hours|laptop|experience|freshers?|targets?|good question|all good|doing well|i am (?:good|fine|great|well|here))\b/u;
/** They asked how she lives: a short sentence that is none of these means "yes, I had it", "in Bengaluru", "two". */
function shortClaim(sentence: string): boolean {
  const s = lifeOf(sentence);
  // "Haha, not yet, I'll grab something after this call": an answer to their question about her meal.
  if (/^(?:(?:ha|haha|hehe|oh|aww?) ?[,.]? ?)*(?:not yet|abhi nahi|abhi tak nahi)\b/.test(s)) return true;
  if ((/\?\s*$/.test(sentence) && !/^(?:haan|yes|no|nahi|ji)\b/.test(s)) || saysAiPlainly(sentence) || NO_CLAIM.test(s) || (NONE_OF_IT.test(s) && !NOT_YET.test(s))) return false;
  if (COURTESY.test(s) && !/\b(?:haan|yes|no|nahi)\b/.test(s)) return false;
  return s.split(' ').filter((w) => /[\p{L}\p{N}]/u.test(w)).length <= 8;
}
/** What is left speaks to the question: she is an AI, has no such thing, or does not talk about it. */
const answersLife = (text: string): boolean => saysAiPlainly(text) || NONE_OF_IT.test(lifeOf(text)) || /\b(?:personal|private)\b/.test(plainOf(text));

/** The result without a human life in it. */
export function withoutLife<R extends { kind: string; text?: string | null }>(result: R, turn: AiTurn): R {
  const words = typeof result.text === 'string' ? result.text.trim() : '';
  if (words === '') return result;
  const asked = turn.unanswered.some(asksHerLife);
  const all = turn.sentencesOf(words);
  // "did you eat lunch? what is the shift?": a short sentence with a word of the other question answers that one.
  const others = asked ? turn.unanswered.flatMap((t) => turn.sentencesOf(t)).filter((s) => !asksHerLife(s)).flatMap((s) => lifeOf(s).split(/[^\p{L}\p{M}\p{N}]+/u)).filter((w) => [...w].length >= 4) : [];
  const ofOthers = (s: string): boolean => { const t = lifeOf(s).split(/[^\p{L}\p{M}\p{N}]+/u); return others.some((w) => t.includes(w)); };
  const line = turn.sentencesOf(turn.line).map((s) => s.trim());
  // She says that she is an AI: her short sentences beside it are no claims.
  const plain = all.some((s) => saysAiPlainly(s));
  const rest = all.filter((s) => line.includes(s.trim()) || !(claimsLife(s) || (asked && !plain && shortClaim(s) && !ofOthers(s))));
  // `raw`: the claim may have gone in another filter, and their question with it.
  const gone = asked && typeof turn.raw === 'string' && !answersLife(words) && turn.sentencesOf(turn.raw).some(claimsLife);
  if (rest.length === all.length && !gone) return result;
  const kept = rest.map((s) => s.trim()).join(' ');
  if (asked) {
    // N126: small talk is no "are you an AI?". The line only when no word of hers is left, or when they ask that, too.
    const left = /[\p{L}\p{N}]/u.test(kept) ? kept : '';
    const text = left !== '' && !turn.unanswered.some(isAiQuestion) ? left : ledText(turn.line, left);
    // "Call me now" or the link stands: its own fixed text goes, and it stays that action.
    if (!/^(?:reply|handoff|unknown)$/.test(result.kind)) return { ...result, text: text === turn.line ? null : text };
    // They asked for something else, too, and that answer may have gone with it: staff see it.
    const more = turn.unanswered.some((t) => turn.sentencesOf(t).some((s) => turn.asks(s) && !asksHerLife(s)));
    if (more && result.kind === 'reply') return { ...turn.noDetail, text } as unknown as R;
    return { ...result, ...(more ? {} : { kind: 'reply' }), text } as unknown as R;
  }
  if (kept !== '' && !(turn.unanswered.some((t) => turn.asks(t)) && answersNothing(kept, turn.sentencesOf))) return { ...result, text: kept };
  if (result.kind === 'reply') return { ...turn.noDetail } as unknown as R;
  if (result.kind === 'send_link') return { ...result, text: kept === '' ? null : kept };
  const { text: _text, ...bare } = result;
  return (kept === '' ? bare : { ...bare, text: kept }) as unknown as R;
}
