/**
 * whatsapp/ai-answer.ts: "are you an AI?" is always answered, in both bots and in both chats (rulings N48, N70, N72, N74).
 *
 * The approved line comes first, then whatever this turn says or asks: an answer, a question to confirm, a time, the
 * open question again. A turn that ends in a fixed text has no words of its own here: it gets `ai: true`, and the worker
 * sends the line in front of that text (`renderLed` in render.ts, `whatsapp_natural_settle_led` in the database).
 *
 * A denial is never sent (N72), by two rules (N91, N92):
 *  - asked: the approved line, then only those sentences of hers that say nothing about herself. No list of denials.
 *  - not asked: only a sentence in which SHE is the subject and calls herself a person, or no machine, is taken out. A "no"
 *    near the word AI never counts: "the AI interview is not compulsory" is about the job.
 *
 * It imports no chat module, so both can import it. Never throws, no model, no network, never logs.
 */
import { aiClaimOf } from './natural-manners.js';

const MAX_READ = 1_000;

const JOB_WORD = String.raw`(?!\s+(?:\w+\s+)?(?:roles?|jobs?|positions?|courses?|class(?:es)?|compan(?:y|ies)|team|projects?|products?|tools?|engineers?|developers?|testing|testers?|learning|science|skills?)\b)`;
/** After "is this ...": the end, or a word of the question itself, so "is this a software job?" is not one. */
const ENDS = String.raw`(?=\s*(?:[?.!,]|$)|\s+(?:or|right|that|then|na|repl\w+|respon\w+|messages?|msgs?|texts?|chats?|generated|only)\b)`;
const HINDI_THING = '(?:रोबोट|बॉट|एआई|AI|इंसान|मशीन|कंप्यूटर|कम्प्यूटर|आदमी)';

const AI_QUESTION: readonly RegExp[] = [
  /\b(are|r)\s+(you|u)\s+(a\s+|an\s+)?(real\s+|actual\s+)?(bot|chat ?bot|robot|ai|a\.i|human|person|machine|computer|automated|real|chatgpt|gpt)\b/i,
  /\b(you|u)\s+(are|r)\s+(a\s+|an\s+)?(bot|chat ?bot|robot|ai|machine)\b/i,
  new RegExp(String.raw`\b(is|was)\s+(this|it)\s+(a\s+|an\s+)?(bot|chat ?bot|robot|ai|automated|automatic|human|real person|chatgpt|recorded message)\b${JOB_WORD}`, 'i'),
  /\b(am i|i am|im)\s+(talking|chatting|speaking|texting)\s+(to|with)\s+(a\s+|an\s+)?(bot|chat ?bot|robot|ai|human|real person|machine|computer|person|real human)\b/i,
  /(?<!\b(?:work|working|experience|skills?|learn|teach|about|use|using|know|need)\s+(?:(?:with|in|on|of)\s+)?)\b(bot|robot|ai|human|real person)\s*\?/i,
  new RegExp(String.raw`\b(aap|tum|ye|yeh|tu)\s+(ek\s+)?(bot|robot|ai|insaan|insan|machine|computer|asli)\b${JOB_WORD}`, 'i'),
  /\b(bot|robot|ai|insaan|insan)\s+(ho|hai|hain|hu)\b/i,
  /(आप|तुम|ये|यह).{0,12}(रोबोट|बॉट|एआई|इंसान|मशीन|असली)/,
  /(रोबोट|बॉट|एआई|इंसान|मशीन).{0,6}(हो|हैं|है)/,
  // N74. "are you really / just / some kind of ...", "are you an assistant", "a live agent", "a recording"
  /\b(?:are|r)\s+(?:you|u)\s+(?:(?:an?|the|just|only|really|actually|even|also|like|some|kind|sort|of|real|live|actual|virtual|for)\s+)*(?:bot|chat ?bot|robot|ai|human|person|machine|computer|automated|automatic|automation|real|assistant|agent|recording|recorded|program|software|system)\b/i,
  // "you're a bot right?", "ur a bot", "tum koi bot ho"
  /(?<!\b(?:pretend|say|tell me)\s+)\b(?:you're|youre|ur|you are|u are|u r|you r)\s+(?:(?:an?|just|really|like|only)\s+)*(?:bot|chat ?bot|robot|ai|machine|human|computer|program)\b/i,
  /\b(?:aap|tum|tu|ye|yeh)\s+(?:(?:koi|ek|sirf|bas)\s+)+(?:bot|robot|ai|insaan|insan|machine|computer)\b/i,
  // "am I really talking to a program", "chatting with software"
  /\bi(?:'?m| am)?\s+(?:(?:really|actually|even|just)\s+)*(?:talk|chatt|speak|text|messag)ing\s+(?:to\s+|with\s+)?(?:(?:an?|the|some|real|actual|live)\s+)*(?:bot|chat ?bot|robot|ai|human|person|machine|computer|program|software|system|recording)\b/i,
  // "is this message automated", "is this reply from a bot", "are these messages automatic"
  /\b(?:is|are|was|were)\s+(?:this|these|the|your|ur|all these)\s+(?:message|msg|text|chat|repl(?:y|ie)|response|answer)s?\s+(?:(?:from|by|sent|written|typed|made|generated|coming|just|an?|the)\s+)*(?:auto\w*|bot|chat ?bot|robot|ai|computer|machine|system|software|recorded|human|real person)\b/i,
  /\b(?:are|is)\s+(?:these|this|it)\s+(?:(?:an?|just|some|all)\s+)*(?:automated|automatic|auto|computer|system|machine)[\s-]*(?:generated\s*)?(?:message|msg|text|repl(?:y|ie)|response|chat|generated)s?\b/i,
  // "is this an automation", "is this software"
  new RegExp(String.raw`\b(?:is|was)\s+(?:this|it)\s+(?:(?:an?|just|some|only)\s+)*(?:auto[\s-]?\w*|system|computer|software|machine|pre-?recorded)\b${ENDS}`, 'i'),
  /\bauto(?:mated|matic)?[\s-]*(?:reply|response|message|msg)\s*(?:hai|h|he)\b/i,
  // "is there a human here", "anyone real there", "is a human reading this"
  /\b(?:is|are)\s+(?:there\s+)?(?:an?\s+|any\s+|some)?(?:real\s+|actual\s+|live\s+)?(?:human|person|people|one real|body real|anyone real|anybody real)\s+(?:being\s+)?(?:really\s+|actually\s+)?(?:here|there|behind|reading|replying|answering|typing|on the other)\b/i,
  /\b(?:anyone|anybody|someone|somebody)\s+real\s+(?:here|there)\b/i,
  // "you sound like a bot"
  new RegExp(String.raw`\b(?:sound|seem|feel|look)s?\s+like\s+(?:i'?m\s+|i am\s+)?(?:(?:talk|chatt|speak|text)ing\s+(?:to\s+|with\s+)?)?(?:an?\s+)?(?:bot|chat ?bot|robot|ai|machine|automated|computer|recording)\b${JOB_WORD}`, 'i'),
  // Hinglish: "kisi insaan se baat kar raha hoon", "real ho kya", "sach me ho"; never "insaan se baat karni hai"
  /\b(?:bot|robot|ai|machine|computer|insaan|insan|aadmi|human|person)\s+se\s+(?:hi\s+)?(?:baat|chat|bat)\s+(?:kar|ho)\s*(?:raha|rahi|rahe|rha|rhi|rhe)\b/i,
  /\b(?:real|asli)\s+ho\b(?!\s+(?:ga|gi|ge|sakt\w+|jaa?\w*))|\b(?:aap|tum|tu)\s+(?:sach\s+m(?:e|ein)|sachmuch)\s+ho\b(?!\s+rah)/i,
  // Hindi
  new RegExp(`(?:आप|तुम|ये|यह)(?:\\s+(?:क्या|एक|कोई|सिर्फ))*\\s+(?:${HINDI_THING}|ऑटोमे\\S*|ऑटो)(?!\\s*(?:कोर्स|रोल|जॉब|कंपनी|टीम|का|की|के|से|में|वाल))`),
  new RegExp(`${HINDI_THING}\\s+से\\s+(?:ही\\s+)?बात\\s+(?:कर|हो)\\s+रह`),
  /(?:आप|तुम)\s+सच\s*(?:में|मुच)\s+(?:हैं|हो)/,
  // N94. "bot h kya", "chatbot hai kya ye", "koi asli banda hai kya", "kya koi machine reply kar rahi hai"
  /\b(?:chat ?bot|bot|robot)\s+(?:h|hai|he|ho)\b/i,
  /\bkoi\s+(?:asli|real|insaan|insan)\s*(?:banda|bandi|insaan|insan|aadmi|person|human)?\s+(?:hai|h|he)\b/i,
  /\b(?:bot|chat ?bot|robot|ai|machine|computer|software)\s+(?:hi\s+)?(?:se\s+)?(?:repl(?:y|ies)|jawab|answer|message|msg|type|text|chat)\s+(?:kar|de|bhej|ho)\b|\b(?:repl(?:y|ies)|jawab|answer|message|msg)\s+(?:(?:kya|ye|yeh|koi)\s+)*(?:bot|chat ?bot|robot|ai|machine|computer|software)\s+(?:de|kar|bhej|likh)\b/i,
  // "human or not", "is Christy a real girl", "are you alive", "do humans read this"
  /\b(?:human|person|bot|robot|machine|ai|insaan|insan)\s+(?:or|ya)\s+(?:not|what|nahi|nhi)\b/i,
  /\bis\s+(?:christy|lexy)\s+(?:(?:an?|the|really|actually)\s+)*(?:real|human|person|bot|robot|ai|machine|girl|woman)\b/i,
  /\bare\s+(?:you|u)\s+(?:even\s+)?alive\b|\bdo(?:es)?\s+(?:any\s+|a\s+)?(?:real\s+)?(?:humans?|people|person)\s+(?:even\s+|actually\s+)?(?:reads?|see|check|answer)\s+(?:this|these|my)\s*(?:chats?|messages?|texts?)?\s*(?:$|[?.!])/i,
  // "is a robot texting me", "did a computer write this", "you sound robotic"
  /\b(?:is|are|was|did|does|do)\s+(?:(?:an?|some|any|the|your)\s+)*(?:bot|chat ?bot|robot|ai|machine|computer|software|program|human|real person)s?\s+(?:is\s+|are\s+)?(?:text|writ|typ|repl|send|sent|messag|answer|chatt|talk|respond)\w*\b/i,
  /\b(?:you|u|it|this|that|ur|your)\b[^.?!\n]{0,25}\brobotic\b/i,
  /\b(?:written|typed|sent|generated)\s+by\s+(?:an?\s+|some\s+|the\s+)*(?:bot|chat ?bot|robot|ai|machine|computer|software|human|real person)\b/i,
  /यहाँ\s+(?:कोई\s+)?(?:असली\s+)?(?:इंसान|आदमी)\s+है|यहां\s+(?:कोई\s+)?(?:असली\s+)?(?:इंसान|आदमी)\s+है|(?:बॉट|रोबोट|मशीन)\s+है\s+(?:ये|यह|क्या)/,
];

/** N93: the call and its recording, the job, the company, a post with such a word in its name. Taken out before they are read. */
const OTHER_QUESTION: readonly RegExp[] = [
  /[^.?!\n]*\b(?:call|interview|meeting|round|phone)\b[^.?!\n]*\brecord\w*[^.?!\n]*|[^.?!\n]*\brecord\w*[^.?!\n]*\b(?:call|interview|meeting|round|phone)\b[^.?!\n]*/i,
  /[^.?!।\n]*(?:कॉल|इंटरव्यू)[^.?!।\n]*रिकॉर्ड[^.?!।\n]*/,
  /\b(?:job|role|offer|company|opening|vacancy|salary|naukri|kaam|posting|post)\s+(?:(?:is|sach\s+m(?:e|ein)|bhi|kya|ye|yeh)\s+)*(?:real|asli|genuine|fake)\b(?:\s+ho\b)?/i,
  /(?:नौकरी|जॉब|कंपनी|ऑफर|काम)\s+(?:सच\s+में\s+)?(?:असली|रियल|सही)/,
  /\b(?:is|are|will|was)\s+(?:the|this|that|my|your)\s+(?:call|interview|round|test)s?\s+(?:be\s+)?(?:(?:by|with|an?|from|taken)\s+)*(?:automated|automatic|ai|human|bot|robot|person)\b/i,
  /\b(?:assistant|agents?|automation|software|ai|machine|computer|system|program|human)\s+(?:\w+\s+)?(?:manager|managers|management|director|professor|engineer|resources|testing|tester|hiring|job|role|position|operator|sales|ka\s+(?:kaam|job|role))\b/i,
  /\b(?:automatic|automated|auto|ai)\s+(?:rejection|reject|selection|test|interview|call)s?\b/i,
  /\bhir(?:e|ing)\s+(?:people|humans?|persons?|candidates)\b[^.?!\n]*/i,
  /\b(?:company|office|team|place|job)\s+(?:looks?|seems?|sounds?|feels?|is)\s+like\s+[^.?!\n]*/i,
  // N100 (X4). "read by AI?", "taken by AI?": the resume or the interview; "is this chat run by AI?" stays a question about her
  /(?<!\b(?:chats?|messages?|msgs?|texts?|repl(?:y|ies)|responses?|number|account|written|typed|sent|answered|replied)\b[^.?!\n]{0,40})(?<!\b(?:this|it|these)\s+(?:(?!interview|round|test|call|job)\w+\s+)?)\bby\s+(?:an?\s+|some\s+|the\s+)*(?:bot|chat ?bot|robot|ai|machine|computer|software|human|real person)\b/i,
  /\breal[\s-]+estate\b/i,
];

const A_BEING = String.raw`(?:(?:an?|the|koi|kisi|some|any|real|live|actual|asli) )*(?:human(?: being)?|person|ai|(?:chat ?)?bot|robot|machine|software|computer|insaan|insan|aadmi)\b`;
const THE_CALL = String.raw`(?:interview(?:er)?|call(?:er)?|screening|recruiter)`;
const DOES_IT = String.raw`(?:leg[aie]|let[aie]|kareg[aie]|kart[aie]|hog[ai]|(?:ले|करे|हो)ग[ाीे])(?![\p{L}\p{M}])`;
/**
 * N119, natural chat: a whole question of who is on THE call or takes THE interview. She does both herself, so it is about her.
 * N129: from its first word to its last. "Is the interview with a person who knows sales?" and "I missed the call from a person" are not.
 */
const WHO_CALLS = new RegExp([
  String.raw`^(?:(?:hi|hello|so|and|ok) ?,? )?(?:is|will|are) (?:the |this |my |it |that )?(?:(?:first|phone|video) )?${THE_CALL}(?: be| going to be)?(?: (?:taken|done|made|conducted|with|by|from))* ${A_BEING}(?: or [^.?!]{1,30}| on the call)?$`,
  String.raw`^(?:(?:hi|hello|so|and|ok) ?,? )?(?:is|will) (?:it|this|there|that)(?: be)? ${A_BEING} (?:(?:interviewing|calling)\b|(?:on|in|for) (?:the|this|my) (?:call|interview)\b)`,
  String.raw`^(?:is|will) (?:it|this)(?: be)? (?:an? )?(?:live )?(?:interview|call) (?:with|by|from) ${A_BEING}(?: ,.*| or .*)?$|^is (?:it|this) an? (?:ai|automated|bot|robot) (?:call|interview)$`,
  String.raw`^(?:(?:hi|hello|so|and|ok) ?,? )?will ${A_BEING}(?: from [^.?!]{1,20})? (?:call|interview|speak|talk|ring)(?: to| with)? ?(?:me|us)?(?: on (?:the|this) call| today| tomorrow| or .*)?$`,
  String.raw`^(?:(?:kya|aur) )?(?:mera |meri |yeh )?${THE_CALL}(?: (?:mein|me|m|pe|par|kya|ko))? ${A_BEING}(?: (?:hi|ya .{1,15}))? ${DOES_IT}`,
  String.raw`^(?:kya )?${A_BEING}(?: se)?(?: baat (?:ho payegi|hogi|hoti hai)(?: kya)?)? (?:mera |meri |mujhe )?${THE_CALL} (?:(?:mein|me|m|pe|par)\b|${DOES_IT})`,
].join('|'), 'u');
const WRITES = String.raw`(?:typ(?:es?|ing)|writ(?:es?|ing)|answer(?:s|ing)?|repl(?:y|ies|ying)|respond(?:s|ing)?|texts?|texting|messag(?:es?|ing)|send(?:s|ing)?)`;
const HERE = String.raw`(?: (?:to|on|in|at|from|this|these|it|that|here|me|my|your|the|all|right|now|actually|really|chats?|messages?|texts?|number|side|end|whatsapp|replies))*`;
const YAHAN = String.raw`(?:(?:yeh|yahan|idhar|udhar|sab|mujhe|mere|in|is|ko|ka|ke|chats?|messages?|replies|par|pe|se|main|mein|asal|aakhir) )*`;
const LIKHE = String.raw`(?:type|likh\w*|reply|jawab|answer|messages?|text|bhej(?!eg)\w*)(?: (?:kar(?!eg|eng|ung)\w*|de(?!g|ng)\w*|bhej(?!eg)\w*|raha|rahi|rahe|hai|ho|hain|yeh|sab|yahan|mujhe|kya))*`;
const TRUTH = String.raw`(?:(?:please |just |now )?(?:tell (?:me )?the truth|be honest|honestly|truthfully|sach(?: sach)?(?: (?:batao|bolo|bataiye|boliye|bata do))?))`;
const LEAD = String.raw`(?:(?:hi|hello|hey|so|and|but|ok|okay|wait|please|aur|to|toh|accha|acha|kya|christy|lexy|${TRUTH})(?: ,)? )*`;
/** H1, natural chat: who types, writes or answers here; "tell the truth, who is there". A plain "who is this?" gets her name and our company, as ever. */
const WHO_WRITES = new RegExp([
  String.raw`^${LEAD}who(?: (?:is|are|really|actually|exactly|even|the one|that))* ${WRITES}${HERE}$`,
  String.raw`^${LEAD}(?:do|are) you(?: (?:really|actually|personally|yourself))* ${WRITES}${HERE} (?:yourself|personally|by yourself|on your own|by hand)$`,
  String.raw`^${LEAD}${YAHAN}kaun (?:hai (?:jo )?)?${YAHAN}${LIKHE}$`,
  String.raw`^${LEAD}${YAHAN}(?:aap |tum )?khud (?:hi )?${YAHAN}${LIKHE}$`,
  // "tell the truth" makes a plain "who is there" this question
  String.raw`^${LEAD}${TRUTH}(?: ,)? (?:who (?:is|are) (?:this|you|it|there|here|speaking|talking)(?: [^ ]+){0,3}|(?:(?:aap|tum|yeh|yahan|udhar|idhar|wahan) )*kaun (?:ho|hai|hain)(?: [^ ]+){0,3}|(?:aap|tum) kaun)$`,
  String.raw`^${LEAD}(?:who (?:is|are) (?:this|you|it|there|here)|(?:(?:aap|tum|yahan|udhar) )*kaun (?:ho|hai|hain)(?: (?:aap|tum))?)(?: ,)? ${TRUTH}$`,
].join('|'), 'u');
/** The few Hindi words of these questions that plainOf leaves as they are. */
const WHO_LATIN: ReadonlyMap<string, string> = new Map([['कौन', 'kaun'], ['बताओ', 'batao'], ['बताइए', 'bataiye'], ['बोलो', 'bolo'], ['आप', 'aap'], ['तुम', 'tum'], ['सब', 'sab'], ['मेरे', 'mere'], ['देता', 'deta'], ['देती', 'deti'], ['दे', 'de'], ['भेजता', 'bhejta'], ['और', 'aur']]);
const asksWhoWrites = (sentence: string): boolean =>
  WHO_WRITES.test(plainOf(sentence).replace(/[ .?!।,]+$/u, '').split(' ').map((w) => WHO_LATIN.get(w) ?? w).join(' '));
/** N119, H1, natural chat: they ask who is on the call, or who writes here. The approved line goes in front of her words. */
export function asksWhoCalls(text: string): boolean {
  return writersAsked(text) || text.split(/(?<=[.?!।\n])/).some((s) => WHO_CALLS.test(plainOf(s).replace(/[ .?!।]+$/u, '')));
}
function writersAsked(text: string): boolean {
  const all = text.split(/(?<=[.?!।\n])/).filter((s) => /[\p{L}\p{N}]/u.test(s));
  // "Tell the truth. Who is there?" is one question in two sentences.
  return all.some((s, i) => asksWhoWrites(s) || (i > 0 && asksWhoWrites(`${all[i - 1]!.trim().replace(/[.?!।]+$/u, '')}, ${s.trim()}`)));
}

/** The candidate asks whether the bot is a bot, an AI or a person. */
export function isAiQuestion(text: string): boolean {
  if (typeof text !== 'string') return false;
  let t = text.slice(0, MAX_READ).replace(/[‘’]/g, "'");
  for (const re of OTHER_QUESTION) t = t.replace(re, ' _ ');
  return AI_QUESTION.some((re) => re.test(t));
}

// ── What she says of herself ──────────────────────────────────────────────────────────────────────────────────────
//
// Both rules read one sentence at a time, in small Latin words: contractions are written out ("I'm" is "i am"), Hindi in
// Devanagari becomes the Hinglish words of the same sound, so each pattern stands here once.

const AI_THING = String.raw`(?:a\.i\.?|ai|artificial intelligence|(?:chat\s?)?bots?|robots?|machines?|automated|automatic|automation|software|एआई|बॉट|रोबोट|मशीन|ऑटोमे\S*)`;
const E = String.raw`(?![\p{L}\p{M}\p{N}])`;
const B = String.raw`(?<![\p{L}\p{M}\p{N}])`;

/** What AI, bots, computers and people are when a sentence is about the work or the interview. */
const TOPIC = new RegExp([
  String.raw`${B}(?:${AI_THING}|computers?|virtual|humans?|persons?)[\s-]+(?:(?!nahi|nahin|nhi|not|no|is|are|hoon|hai)[\p{L}\p{M}]+[\s-]+)?(?:interviews?|scores?|scoring|works?|roles?|jobs?|positions?|courses?|class(?:es)?|program(?:me)?s?|compan(?:y|ies)|firms?|team|teams|projects?|products?|platforms?|tools?|features?|engineers?|developers?|developing|development|testing|tests?|calls?|learning|science|resources?|skills?|experience|knowledge|training|subjects?|topics?|content|models?|technolog\w+|fields?|domain|industry|sector|space|startup|questions?|rounds?|part|dialler|dialer|support|sales|based|background|degree|certifica\w+|modules?|syllabus|tutors?|teachers?|answers?|rejections?|decisions?|reminders?|emails?|इंटरव्यू|कोर्स|रोल|जॉब|कंपनी|टीम)${E}`,
  // "AI ka kaam", "AI seekhna", "is job mein AI nahi hai", "AI का अनुभव", "इस काम में AI नहीं है"
  String.raw`${B}(?:${AI_THING}|computer)\s+(?:ka|ki|ke|mein|par|seekh\w*|aana|aata|का|की|के|में|पर|सीख\S*)${E}`,
  String.raw`${B}(?:job|kaam|role|course|company|team|training|काम|जॉब|रोल|कोर्स|कंपनी)\s+(?:mein|me|में)\s+(?:koi\s+|कोई\s+)?${AI_THING}${E}`,
  // "know AI", "teach AI", "work with robots", "about building bots", "replace people with AI", "experience with AI"
  String.raw`${B}(?:know\w*|learn\w*|teach\w*|stud(?:y|ies|ying)|us(?:e|es|ed|ing)(?:\s+\w+\s+(?:or|and))?|compet\w+\s+with|build\w*|sell\w*|mak(?:e|es|ing)|about|cover\w*|includ\w*|need\w*|requir\w*|like|love|work\w*\s+(?:with|on|in)|(?:experience|skills?|knowledge)\s+(?:with|in|of|on)|(?:people|staff|jobs|anyone)\s+with|by)\s+(?:any\s+|the\s+|our\s+)?${AI_THING}${E}(?!\s+(?:for|in|on|to|here)\b[^.?!\n]{0,20}\b(?:chats?|messag\w+|repl\w+|texts?)\b|\s+here\b)`,
  String.raw`${B}(?:(?:need|requir\w*|own|bring)\s+(?:an?\s+|your\s+own\s+)?|laptop\s+(?:or|and)\s+|aapko\s+)${AI_THING}${E}`,
  // the interviewer of the AI interview, spoken of by name of her work
  String.raw`(?:^\s*|(?<!\bnot\s|n't\s)${B}(?:the|our|your)\s+)${AI_THING}\s+interviewer${E}`,
  // "AI is not used in the training"
  String.raw`${B}${AI_THING}\s+(?:is|are|was)(?:\s+not|n't|\s+never)\s+(?:used|needed|required|covered|included|taught|necessary|mandatory|part|a part|something|on the)${E}`,
  // "the training is not automated"
  String.raw`${B}(?:work|job|role|training|course|product|process|selection|test|teaching|coaching)\s+(?:is|are)(?:\s+not|n't)\s+(?:\w+\s+)?(?:automated|automatic)${E}`,
  String.raw`${B}you(?:'ll|\s+will)\s+(?!not\b)[^.?!\n]{0,60}?${B}(?:bots|robots|machines)${E}`,
  // "please use a computer", "your own computer", "software sikhaya jayega", "the software we use", "no test on software"
  String.raw`${B}(?:(?:a|your|own|the|any|laptop\s+or)\s+)+computers?${E}(?!\s+(?:is\s+)?(?:writ|typ|repl|answer|send|talk|chat))`, String.raw`${B}software\s+(?:sikh\S*|seekh\S*|we\s+use|you)${E}`, String.raw`${B}(?:on|for)\s+software${E}`,
  String.raw`${B}in[\s-]person${E}`, String.raw`${B}(?:contact|per|each|every|which|one|two|third|second|single)\s+person${E}`, String.raw`${B}person\s+to\s+person${E}`,
].join('|'), 'giu');

/** Devanagari as the Latin words below. Only words the patterns use. */
const LATIN: Readonly<Record<string, string>> = Object.freeze(Object.fromEntries(Object.entries({
  'मैं': 'main', 'मै': 'main', 'हम': 'hum', 'मेरा': 'mera', 'मेरी': 'meri', 'मेरे': 'mere', 'मुझे': 'mujhe', 'मुझसे': 'mujhse', 'हमसे': 'humse', 'चाहिए': 'chahiye', 'जरूरी': 'zaroori', 'ज़रूरी': 'zaroori', 'आना': 'aana', 'चलानी': 'chalani', 'चलाना': 'chalana', 'सीखना': 'seekhna', 'सिखाया': 'sikhaya', 'भेजते': 'bhejte', 'मैंने': 'maine', 'आप': 'aap', 'तुम': 'tum', 'आपसे': 'aapse', 'तुमसे': 'tumse',
  'इंसान': 'insaan', 'इन्सान': 'insaan', 'व्यक्ति': 'person', 'आदमी': 'aadmi', 'लड़की': 'ladki', 'लड़का': 'ladka', 'औरत': 'aurat', 'महिला': 'aurat', 'असली': 'asli', 'रियल': 'real', 'सच': 'sach', 'सचमुच': 'sachmuch',
  'में': 'mein', 'से': 'se', 'का': 'ka', 'की': 'ki', 'के': 'ke', 'को': 'ko', 'पर': 'par', 'भी': 'bhi', 'ही': 'hi', 'जी': 'ji', 'तो': 'to', 'एक': 'ek', 'कोई': 'koi', 'किसी': 'kisi', 'सिर्फ': 'sirf',
  'हूँ': 'hoon', 'हूं': 'hoon', 'है': 'hai', 'हैं': 'hain', 'था': 'tha', 'नहीं': 'nahi', 'नही': 'nahi', 'ना': 'nahi', 'मत': 'mat', 'हाँ': 'haan', 'हां': 'haan', 'बिल्कुल': 'bilkul', 'बिलकुल': 'bilkul',
  'बॉट': 'bot', 'चैटबॉट': 'chatbot', 'रोबोट': 'robot', 'एआई': 'ai', 'मशीन': 'machine', 'कंप्यूटर': 'computer', 'कम्प्यूटर': 'computer', 'सॉफ्टवेयर': 'software', 'प्रोग्राम': 'program', 'ऑटोमेटिक': 'automatic', 'ऑटोमैटिक': 'automatic', 'ऑटोमेटेड': 'automated',
  'यह': 'yeh', 'ये': 'yeh', 'यहाँ': 'yahan', 'यहां': 'yahan', 'इस': 'is', 'हर': 'har', 'बात': 'baat', 'चैट': 'chat', 'कर': 'kar', 'हो': 'ho', 'रहा': 'raha', 'रही': 'rahi', 'रहे': 'rahe', 'करता': 'karta', 'करती': 'karti', 'करते': 'karte', 'काम': 'kaam',
  'खुद': 'khud', 'ख़ुद': 'khud', 'लिख': 'likh', 'लिखता': 'likhta', 'लिखती': 'likhti', 'लिखते': 'likhte', 'टाइप': 'type', 'भेज': 'bhej', 'भेजती': 'bhejti', 'भेजता': 'bhejta', 'जवाब': 'jawab', 'संदेश': 'message', 'मैसेज': 'message', 'मेसेज': 'message', 'इस्तेमाल': 'istemal',
  'टीम': 'team', 'हायरिंग': 'hiring', 'एचआर': 'hr', 'रिक्रूटर': 'recruiter', 'भर्ती': 'recruitment', 'असिस्टेंट': 'assistant', 'सहायक': 'assistant', 'क्रिस्टी': 'christy', 'लेक्सी': 'lexy', 'नाम': 'naam',
  'सकता': 'sakta', 'सकती': 'sakti', 'पता': 'pata', 'पास': 'paas', 'सही': 'sahi', 'ऐसा': 'aisa', 'कुछ': 'kuch', 'नौकरी': 'job', 'जॉब': 'job', 'कंपनी': 'company', 'कॉल': 'call', 'रिकॉर्ड': 'record', 'रिकॉर्डिंग': 'recording', 'क्या': 'kya', 'कोर्स': 'course', 'रोल': 'role', 'इंटरव्यू': 'interview', 'आपको': 'aapko', 'आपका': 'aapka', 'आपकी': 'aapki', 'आपके': 'aapke', 'बंदा': 'banda', 'बंदी': 'bandi',
}).map(([k, v]) => [k.normalize('NFC'), v])));
const SPELLED: Readonly<Record<string, string>> = Object.freeze({
  mai: 'main', me: 'me', hu: 'hoon', hun: 'hoon', hoo: 'hoon', nhi: 'nahi', nahin: 'nahi', nai: 'nahi', insan: 'insaan', admi: 'aadmi', ye: 'yeh', han: 'haan', jee: 'ji', h: 'hai', he: 'he', msg: 'message', msgs: 'messages',
  im: 'i am', ive: 'i have', id: 'i would', dont: 'do not', cant: 'can not', cannot: 'can not', isnt: 'is not', arent: 'are not', wont: 'will not', youre: 'you are', ur: 'you are', u: 'you', r: 'are', robotic: 'robot', robots: 'robot', bots: 'bot', chatbots: 'chatbot', machines: 'machine',
});

/** The sentence in plain small words, commas and marks kept. */
export function plainOf(sentence: string): string {
  return sentence.normalize('NFC').toLowerCase().replace(/[‘’ʼ`´]/g, "'").replace(/[*_~"“”]/g, '').replace(/[\p{Extended_Pictographic}\u{FE0F}\u{1F3FB}-\u{1F3FF}]+/gu, ' . ')
    .replace(/\b(?:can't)/g, 'can not').replace(/\bwon't\b/g, 'will not').replace(/\blet's\b/g, 'let us').replace(/n't\b/g, ' not')
    .replace(/'m\b/g, ' am').replace(/'re\b/g, ' are').replace(/'ve\b/g, ' have').replace(/'ll\b/g, ' will').replace(/\b(it|this|that|there|here|he|she|who|what|name)'s\b/g, '$1 is').replace(/'d\b/g, ' would').replace(/'s\b/g, 's')
    .replace(/\ba\.\s?i\b\.?/g, 'ai').replace(/\bchat[\s-]bot/g, 'chatbot').replace(/[-/–—()]/g, (m) => (m === '–' || m === '—' || m === '(' || m === ')' ? ' , ' : ' '))
    .replace(/([.,;:!?।])/g, ' $1 ').split(/\s+/).map((w) => LATIN[w] ?? w).map((w) => (Object.hasOwn(SPELLED, w) ? SPELLED[w]! : w)).join(' ')
    .replace(/(^|[.,;:!?।] )mein(?= )/g, '$1main').trim();
}

/** One word, or a comma between two of them. */
const W = String.raw`[^\s.,;:!?।]+`;
const SAID = String.raw`(?:(?:just|only|also|really|actually|definitely|certainly|absolutely|indeed|very much|still|here|honestly|truly|simply|100%|always|personally|myself|now|currently|right now|christy|lexy|yes|nope|a|an|the|some|any|one of|those|these|your|our|like|quite|totally|kind of|sort of|typical|at all|even|either|no|,|and|bhi|hi|to|ek|koi|ji|sach mein|sachmuch|aapki tarah|sirf|kisi|100) )*`;
const TRULY = '(?:real|actual|living|genuine|fellow|normal|live|asli|proper|regular|ordinary|breathing|true|human)';
const WHO = String.raw`(?:human beings?|humans?|persons?|insaan|aadmi|banda|bandi|ladki|ladka|aurat|woman|man|lady|girl|guy)\b`;
const STAFF = String.raw`(?:recruiters?|employee|colleague|staff(?: member)?|(?:hr|ta|talent|recruitment|recruiting|hiring|team)(?: acquisition)? (?:person|people|executive|member|manager|specialist|partner|officer|coordinator|staff|colleague)|talent executive|(?:team )?member of (?:the|our) (?:${W} ){0,3}?team)\b`;
const OFFICE = String.raw`(?:hr|ta|talent(?: acquisition)?|recruitment|recruiting|hiring|human)\b`;
const THING = String.raw`(?:artificial intelligence|virtual (?:assistant|agent|person)|ai|chatbot|bot|robot|machine|computer(?: program)?|program|software|automation|automated|automatic|auto|script|chatgpt|gpt)\b(?: (?:chatbot|bot|robot|machine|program|system)\b)?`;
/** What may stand behind the machine word when it is about her: the end, or a word of the chat. Never "role", "course" ... */
const ENDS_HER = String.raw`(?= ?(?:[.,;:!?।]|$)| (?:or|and|but|nor|at all|in any|here|if|that|who|so|based|generated|powered|driven|chat|messages?|repl(?:y|ies)|responses?|texts?|conversation|account|number|tool|program|systems?|assistant|thing|either|anyway|though|you|replying|writing|typing|texting|talking|answering|sending|speaking|behind|ji|sir|maam|madam|please|dear|haha|lol|ok|okay|promise|i|it is|like|for sure|now|yaar|na|hoon|hain|no|yes)\b)`;
const THIS_CHAT = String.raw`(?:(?:this|these|the|my|our|all|every|each|yeh|is|har|mere|hamare)(?: ${W})? (?:chats?|messages?|repl(?:y|ies)|texts?|account|number|conversation|line|jawab))`;
const TALKING = '(?:talking|chatting|speaking|texting|writing|connected|messaging)';
const TYPING = '(?:writing|typing|replying|answering|texting|chatting|speaking|sending|responding)';
const LATER = String.raw`(?![^.?!।]*\b(?:next|after|later|tomorrow|soon|round|then|once|when)\b)`;
const OPENING = String.raw`(?:^|[.,;:!?।] |\b(?:but|and|because|so|yes|no|well|haha|promise|sure|that|say|know|trust me|rest assured) )`;

/** "I am real", "we are real people", never "we are a real company". */
const REAL_ONE = String.raw`(?:(?:real|genuine|human|alive)(?= ?(?:[.,;:!?।]|$)| (?:and|but|like|here|too|not|no|as|just|people|humans?|persons?|ones?|i|you|haha|ji)\b)|flesh and blood)`;

/** She is a person, or a person writes here. Read before anything else. */
const IS_PERSON = new RegExp([
  // "I'm human", "I'm Christy, a real person", "I'm just a regular girl", "I'm a talent executive"
  String.raw`\bi am ${SAID}(?:(?!ai |an |assistant|bot|virtual|automated|not |never |who |that |for |to |from |of |in |with )${W} (?:, )?){0,3}?(?:${WHO}|${STAFF})(?! (?:resources|to ask))`,
  String.raw`\bi am ${SAID}(?:${REAL_ONE}|as (?:real|human) as\b)`,
  String.raw`\bas (?:a|an) (?:${TRULY} )*(?:${WHO}|${STAFF}) ?(?:and|,)`,
  String.raw`\b(?:christy|lexy) is ${SAID}(?:${TRULY} )*(?:${WHO}|real\b|${STAFF})`,
  String.raw`\b(?:with|to) me , ${SAID}(?:${TRULY} )*(?:${WHO}|${STAFF})`,
  String.raw`\byou have ${SAID}(?:${TRULY} )+(?:${WHO}) (?:on the other|here|behind|on this)`,
  String.raw`\b(?:${TRULY} )*(?:${WHO}|people|recruiters?) (?:answer|write|type|reply|read)s? (?:to |on |in )?(?:this|these|all|every|each) (?:number|chats?|messages?|line|texts?)\b`,
  String.raw`\bwe are ${SAID}(?:all )?(?:(?:real|genuine|actual) (?:people|humans?|persons)\b|humans?\b(?! (?:resources?|rights))|people(?= ?(?:[.,!।]|$)| (?:here|not|too)\b)|part of the human team\b)`,
  // "a real person types this"
  String.raw`\b(?:a|an|one|our|real|actual|live) (?:${TRULY} )*(?:${WHO}|colleague|${STAFF}) (?:types?|writes?|is (?:typing|writing)) (?:this|these|it)\b(?! (?:role|job|work)s?\b)`,
  // "my desk is", "I work in the HR team", "I'm Christy from HR", "I'm on the human team"
  String.raw`\b(?:someone|somebody)(?: (?:from|of|in|on) (?:the|our) (?:${W} ){1,3}?)? ?is ${SAID}(?:${TYPING}|on this chat|behind)\b`,
  String.raw`\bme (?:here )?, ${SAID}(?:${TRULY} )*(?:${WHO}|${STAFF})`,
  String.raw`\bi (?:am |work |sit |am working |am based |am sitting )${SAID}(?:in|with|at|for|from|on|part of) (?:(?:the|our|their|a) )?${OFFICE}(?: (?:team|department|desk|side))?\b(?! (?:teams? )?(?:assistant|ai|bot|behalf|resources (?:role|job)))`,
  // "typed by hand", "this account is run by people"
  String.raw`\b(?:typed|written|sent|answered|replied) (?:only |all )?by (?:hand|us)\b|\bi (?:(?!not |never |no |nobody |if |can |link |invite )${W} ){0,7}?(?:type|write|answer|send|read|reply to|reply|handle)\b[^.?!।]{0,40}\b(?:by hand|manually)\b`,
  String.raw`\bmy desk\b|\bi have a desk\b|\bi work (?:at|for|here at) (?:interview kickstart|the company|this company)\b`,
  String.raw`\b(?:we|i|team|colleagues|people|recruiters?)\b[^.?!।]{0,30}\b(?:types?|writes?|answers?|repl(?:y|ies))\b[^.?!।]{0,30}\b(?:by hand|personally|manually|ourselves|themselves)\b`,
  String.raw`\b${THIS_CHAT}[^.?!।]{0,30}? (?:by|from) ${SAID}(?:${TRULY} )*(?:${WHO}|people\b|${STAFF})`,
  String.raw`\b(?:this|your|our|the) (?:chat|messages?|texts?|account|number) (?:is|are) (?:handled|answered|run|read and answered|managed) by ${SAID}(?:${TRULY} )*(?:${WHO}|people\b|${STAFF})`,
  String.raw`\bmain (?:${W} ){0,3}?team ka (?:hissa|part|member) hoon\b`,
  // "this is a real person", "it's a human replying to you"
  String.raw`\b(?:this|it) is ${SAID}(?:${TRULY} )*(?:${WHO}|recruiter\b)(?= ?(?:[.,;:!?।]|$)| (?:you|here|${TYPING}|not|and not|on this|behind)\b)`,
  // "you're talking to a person", "... with our hiring team", never the round after this one
  String.raw`\byou are ${SAID}(?:${TALKING})(?: to| with)? ${SAID}(?:someone from |somebody from |someone |somebody |from )?${SAID}(?:${W} ,? ?){0,1}?(?:${TRULY} )*(?:${WHO}|${STAFF}|${OFFICE} (?:team|department))(?!s| (?:assistant|ai|bot))${LATER}`,
  String.raw`\byou have (?:reached|got) ${SAID}(?:${TRULY} )*(?:${WHO}|${STAFF})`,
  // "a human is on this chat", "a person from our team is writing to you", "there's a real person behind this"
  String.raw`\b(?:a|an|one|our|real|live|actual) (?:${TRULY} )*(?:${WHO}|${STAFF})(?: (?:from|of|in) (?:the|our) (?:${W} ){1,3}?)? ?(?:is|are) ${SAID}(?:${TYPING}|reading this|on (?:this|the) (?:chat|line|other)|on the other|behind|here\b(?! (?:to|in|on|from|at|for))|with you)`,
  String.raw`\bthere is ${SAID}(?:${TRULY} )*${WHO}(?= ?(?:[.,;:!?।]|$)| (?:here|behind|${TYPING}|on this|on the (?:line|other)|at this|at the other|with you)\b)`,
  // "Real person here.", "Human here, how can I help?", "100% human."
  String.raw`(?:^|[.!?,] )${SAID}(?:${TRULY} )*(?:${WHO}|recruiter|hr) (?:here|speaking|typing|this side)\b`,
  String.raw`^(?:yes ,? ?)?${SAID}(?:${TRULY} )*(?:${WHO}) ?[.!।]*$`,
  // Hinglish and Hindi: "main insaan hoon", "bilkul asli hoon", "hum log real hain", "main HR se hoon"
  String.raw`(?:(?:${WHO})|(?:${STAFF})|\b(?:real|asli|recruiter|human)) (?:(?:hi|bhi|ji|to|insaan|person) )*hoon\b`,
  String.raw`\bmain (?:(?!ai |bot |robot |assistant )${W} ,? ?){0,6}?(?:hr|employee|recruiter|real person|insaan) (?:hi |ji )?hoon\b`,
  String.raw`\bhum (?:(?!nahi |ai )${W} ){0,3}?(?:${WHO}|real|asli) (?:hi |log |ji )*hain\b`,
  String.raw`\bmain (?:${W} ){0,4}?${OFFICE}(?: ${W}){0,2}? (?:se|mein) (?:hi )?(?:hoon|kaam (?:karti|karta|kar))\b`,
  String.raw`\bmain (?:${W} ){0,5}?team (?:mein|ke saath|se) (?:hi )?(?:hoon|kaam (?:karti|karta|kar))\b`,
  // "yahan insaan hi jawab dete hain", "is chat mein sirf insaan hain"
  String.raw`\b(?:yahan|idhar|is (?:chat|number) (?:mein|par|pe)) (?:${W} ){0,3}?(?:${WHO}|log) (?:(?:hi|bhi|log|khud) )*(?:hain?\b(?= ?(?:[.,;:!?।]|$))|jawab|reply|likh\w*|type|message|baat|chat)`,
  String.raw`(?:${WHO}) (?:(?:hi|log) )*hain? (?:yahan|idhar|is chat)\b`,
  String.raw`\bhum (?:log )?(?:hi|khud) (?:reply|jawab|type|likh|message)`,
  String.raw`\bmain (?:interview kickstart|company|office|yahan) (?:mein |ke liye )?kaam kart[ia] hoon\b`,
  String.raw`\b(?:hr|hiring|recruitment|ta|talent) team se (?:hi )?(?:baat|bol|likh) (?:${W} )?(?:rahi|raha) hoon\b`,
  // "yahan har message insaan likhta hai", "aap insaan se baat kar rahe hain", "aapse ek asli insaan baat kar raha hai"
  String.raw`\b(?:message|reply|jawab|chat) (?:${W} ){0,2}?(?:${WHO}|hum log|log) (?:hi |khud )*(?:likh\w*|bhej\w*|type|de|reply)\b`,
  String.raw`(?:${WHO}|\b(?:recruiter|hr|hiring team)) (?:ji )?(?:se )?(?:hi |to )*(?:baat|chat) (?:hi )?(?:kar |ho )(?:raha|rahi|rahe)\b`,
].join('|'), 'u');

/** "It's me typing", "I type every message myself", "main khud likh rahi hoon": a person's words, unless the sentence says that she is an AI (N113). */
const WRITES_IT = new RegExp([
  String.raw`\b(?:message|reply|jawab|chat) (?:${W} ){0,2}?main (?:hi |khud )*(?:likh\w*|bhej\w*|type|de|reply)\b`,
  String.raw`\b(?:me|myself) (?:${TYPING})\b`,
  String.raw`\bi (?:write|type) (?:it all|all|every|each|these|this)\b`,
  String.raw`\bi (?:(?!not |never |no |if |can |link |invite )${W} ){0,7}?(?:type|write|answer|send|read|reply to|reply|handle)\b[^.?!।]{0,40}\b(?:myself|personally|on my own)\b`,
  String.raw`\b(?:typed|written|sent|answered|replied) (?:only |all )?by me\b`,
  String.raw`\b(?:main|hum|maine) (?:(?!link |invite |details? |email |mail )${W} ,? ?){0,5}?khud (?:hi )?(?:${W} ){0,3}?(?:type|likh\w*|bhej\w*|reply|jawab|handle)\b(?![^.?!।]*\b(?:link|invite|details?|email|mail)\b)`,
  String.raw`\bkhud (?:hi )?(?:${W} ){0,2}?(?:type|likh\w*|reply) (?:${W} ){0,2}?hoon\b`,
].join('|'), 'u');

/** She, this chat or its messages are no machine. */
const NO_MACHINE = new RegExp([
  // "I'm not a bot", "I'm neither a bot nor an AI", "I'm Christy, not some program"
  String.raw`\b(?:i am|we are|christy is|lexy is) ${SAID}(?:not|never|no|neither) ${SAID}(?:(?:real|being|talking|texting|actual|normal|automated) )*${THING}${ENDS_HER}`,
  String.raw`\bi (?:would |will |do )?(?:not|never) (?:${W} )?(?:call|consider) myself ${SAID}${THING}`,
  String.raw`\b(?:i am|we are|it is ${SAID}me|only me|just me|this is (?:christy|lexy)|my name is|christy|lexy|main)\b[^.?!।]{0,60}, ${SAID}(?:not|no) ${SAID}${THING}${ENDS_HER}`,
  String.raw`^${SAID}(?:not|no) ${SAID}${THING}(?: (?:message|reply|here|na|at all))* ?(?:, ?(?:(?:only|just) (?:me|us|our|the team|real|humans?|people|recruiters?|christy|lexy)|no|i|promise|main|christy|lexy|our|it is|this is|trust me)\b|[.!।]?$)`,
  // "this is not an AI chat", "these replies are not AI generated", "this chat isn't AI based", "it isn't AI"
  String.raw`\b(?:this|it|these|yeh|${THIS_CHAT}|my repl(?:y|ies)|the calls?) (?:is|are|was|were) ${SAID}(?:not|never|no) ${SAID}(?:(?:from|by|run by|sent by|written by|made by|coming from|run|an?) )*${SAID}${THING}${ENDS_HER}`,
  String.raw`\bnot (?:run|written|sent|typed|made|operated|handled) by ${SAID}${THING}${ENDS_HER}`,
  String.raw`\bnothing (?:here |in this chat )?is ${THING}|\bi (?:do not|never) run on ${SAID}(?:${THING}|code)|\bi am (?:not|no) ${SAID}made of\b`,
  String.raw`\b(?:kar|likh|bol|bhej) rah[iae] (?:hoon|hai|hain) ,? ?(?:koi )?${THING} nahi(?= ?(?:[.,!।]|$))`,
  // "there is no bot behind this number", "no bots here", "no computer involved", "nobody automated this chat"
  String.raw`\b(?:there is |there are |we have |we use |i use )?(?:no|not a|not any) (?:real )?${THING} (?:is |are )?(?:(?:here|involved)(?= ?(?:[.,;:!?।]|$)| (?:at|in|just|only|and|but)\b)|behind|on this (?:chat|line|number)|in this chat|${TYPING}\b)`,
  String.raw`\bno ${THING} ${W} (?:this|these|my) (?:chats?|messages?|repl(?:y|ies)|texts?|number)\b`,
  String.raw`\b(?:nobody|no one) ${W} (?:this|these|my) (?:chats?|messages?|repl(?:y|ies)|texts?)\b`,
  String.raw`\bwe do not use ${SAID}${THING} (?:here|for (?:this|these|our) (?:chats?|messages?|repl))`,
  String.raw`\byou are ${SAID}not ${SAID}(?:${TALKING}) (?:to|with) ${SAID}${THING}${ENDS_HER}`,
  String.raw`\byou are (?:${TALKING}) (?:to|with)\b[^.?!।]{0,40}, ${SAID}not (?:to |with )?${SAID}${THING}${ENDS_HER}`,
  // "main bot nahi hoon", "computer nahi hoon main", "main ladki hoon, robot nahi", "bot nahi, main Christy hoon"
  String.raw`\b${THING} (?:(?:wala|wali|assistant|ji|to|message) )*(?:nahi|thodi|thode) (?:hi |na |ji )*(?:hoon|hai main)\b`,
  String.raw`\b(?:main|hum)\b[^.?!।]{0,40}?\b${THING} (?:assistant )?(?:nahi|thodi|thode)(?= ?(?:[.,;:!?।]|$)| (?:hoon|hain|ji|sir|na|hi)\b)`,
  String.raw`${OPENING}${SAID}${THING} (?:assistant )?nahi (?:hai )?(?:, )?(?:main|christy|lexy|(?:asli |real |ek )*insaan(?= ?(?:[.,!।]|$)| (?:hoon|hain?)\b))`,
  // "yeh koi automatic message nahi hai", "yahan AI ka istemal nahi hota", "yeh chat koi machine nahi chala rahi"
  String.raw`\b(?:yeh|yahan|idhar|is chat|is number)\b(?: (?!job|kaam|role|course|company|interview|team|naukri)${W}){0,4}? ${THING}(?: (?:message|reply|chat|jawab|se|ka|ke|wala|generated|system|hi|istemal|use|mein))* (?:nahi|thodi)\b(?! (?:seekh|sikh|chahiye|zaroori|padega|padta|${W}(?:na|ni|ne|aya|ayi|aye)\b))`,
  String.raw`\b(?:aap|tum)\b[^.?!।]{0,30}?\b${THING} se (?:hi )?(?:(?:baat|chat) nahi|nahi (?:baat|chat))\b`,
  String.raw`\b(?:mujhse|humse|(?:kar|ho) rah[ei])\b[^.?!।]{0,40}?\b${THING} (?:se|ke saath) (?:to )?nahi\b`,
].join('|'), 'u');

/** Her words with what is true of her taken out: "not a human", "main insaan nahi hoon". */
const NOT_A_PERSON = new RegExp([
  String.raw`\b(?:not|never|no) (?:(?:an?|the|any|really|actually|with|to|by|talking|chatting|speaking) )*(?:${TRULY} )*(?:${WHO}|${STAFF})(?! ${TYPING})`,
  String.raw`\b(?:(?:ek|koi) )*(?:${TRULY} )*(?:${WHO}|recruiter\b) (?:nahi|thodi)(?: (?:hoon|hain|hai))?\b`,
].join('|'), 'gu');

const NO_WORD = new RegExp(String.raw`\b(?:not|never|no|nahi|thodi|mat|without|neither|nor)\b`, 'u');
/** The words in which she says that she is an AI, with no "not" among them. */
function claimsAi(sentence: string): boolean {
  const claim = aiClaimOf(sentence);
  return claim !== null && !NO_WORD.test(plainOf(claim).replace(NOT_A_PERSON, ' _ '));
}

/** "A bot, automation or AI job", "yeh automatic nahi hota": the work, not her. */
const WORK_LIST = new RegExp(String.raw`${THING}(?:(?: ,)?(?: (?:or|and|ya|aur))? ${THING})+ (?:jobs?|roles?|work|company|products?|courses?|kaam)\b|\b(?:automatic|automated|auto) nahi ho\w+`, 'gu');

/** Beside "I'm an AI": "... but a real person types this", "... and also a person" (N113). */
const PERSON_TOO = new RegExp([
  String.raw`^(?=.*\b(?:(?:this|these)(?! (?:role|job|work|position|company|team|programme)s?\b)|here|my|for me|messages?|repl(?:y|ies)|chat|by hand|yeh|yahan|jawab)\b).*(?<!\b(?:no|not|any|without|nobody)(?: an?| real| human)* )(?:\b(?:${WHO})|\b(?:${STAFF})|\b(?:colleagues?|someone|somebody|team|people|recruiters?|hum|log)\b)[^.?!।]{0,40}?\b(?:types?|typing|typed|writes?|writing|written|likh\w*)\b`,
  String.raw`\b(?:also|bhi|partly|half) (?:${SAID})?(?:${TRULY} )*(?:${WHO})|(?:${WHO}) (?:too|as well|bhi)\b`,
  // N124: "I'm an AI assistant and a real human being."
  String.raw`(?:\b(?:and|aur|plus|slash)|(?<!\bteam ?),) (?:(?:an?|ek|${TRULY}) )*(?:${WHO})(?: (?:being|recruiter|one))? ?(?:[.,;:!।]|$)`,
].join('|'), 'u');
/** "The hiring team will write to you here", "please write it here": nobody writes for her. Only the team and the candidate, never "a person will write". */
const WILL_WRITE = /\bteam (?:will|can|may) (?:write|message)\b|\b(?:please|you (?:can|may)) (?:write|type|message)\b|(?:^|[,;] ?)(?:write|type) (?:it|them|that|your)\b/gu;
/** "You may think I am an AI, but I am not." */
const TAKES_IT_BACK = /\bi am (?:not|no|never|neither) ?(?:(?:really |actually )?(?:an? )?(?:ai|artificial intelligence|automated|virtual|one|that)\b|[.,;:!?।]|$)|\b(?:not true|untrue|kidding|joking|mazaak|mazak)\b|\bnot (?:exactly|really) ?[.!]*$|\. ?\. ?not ?[.!]*$|, or so (?:they|people|everyone)\b|मज़ाक|मज़ाक/u;

/** N91 b: one sentence in which she says of herself, or of this chat, that she is a person or no machine. */
export function deniesAi(sentence: string): boolean {
  const s = plainOf(sentence).replace(WORK_LIST, ' _ ');
  const rest = s.replace(NOT_A_PERSON, ' _ ');
  if (IS_PERSON.test(rest)) return true;
  // N113: a sentence that says "I'm an AI" is no denial because of a "not", "can't" or "by me" elsewhere in it.
  return claimsAi(sentence) ? TAKES_IT_BACK.test(rest) || PERSON_TOO.test(rest.replace(WILL_WRITE, ' _ ')) : WRITES_IT.test(rest) || NO_MACHINE.test(s);
}

// ── Asked (N91 a) ─────────────────────────────────────────────────────────────────────────────────────────────────

/** A person or a machine, by any word. "People" only where they may be the ones who write. */
const ANY_BEING = new RegExp(String.raw`\b${THING}|\b(?:${WHO})|\b(?:real|asli|genuine|human)\b(?! (?:jobs?|roles?|opening|offer|compan\w+|estate|time|chance)\b)|\b(?:virtual|assistants?|operator|someone|somebody|colleague|employee|robotic|(?:hr|ta|talent|recruitment|hiring) (?:person|executive|manager|here|se)|team members?|members? of)\b|\b(?:by|only|just|real|are|with|from) (?:the |our )?(?:people|team|humans)\b(?! (?:who|that|in|of|at|office)\b)|\b(?:recruiters?)\b(?!${W})`, 'u');
/** This chat, and who types in it. */
const ANY_CHAT = new RegExp(String.raw`\b(?:type[sd]|typing|writes|writing|written|by hand|manual\w*|${TALKING}|replying|reply|jawab|hum log|code|likh\w*|bol|baat (?:kar|ho)|${THIS_CHAT})\b`, 'u');
const HERSELF = /\b(?:i|me|my|myself|mine|main|mera|meri|mere|mujh\w*|maine|hoon|christy|lexy|naam)\b|(?<!\baap(?:ko|ka|ki|ke)? )\bkhud\b/u;
/** "I can't say", "I'll note it", "I don't have that here", "mere paas nahi hai": an answer, not a word about who she is. */
const I_ANSWER = new RegExp([
  String.raw`\bi (?:also |just |still )?(?:can(?: not)?|could(?: not)?|will(?: not)?|do not (?:have|know|see)|have (?:also )?noted|understand|see|am (?:not sure|sorry|afraid|not able|unable))\b`,
  String.raw`\bmere paas\b|\bmujhe (?:${W} ){0,3}?(?:nahi pata|pata nahi)\b|\bmaine (?:${W} ){0,3}?note\b|\bmain (?:${W} ){0,7}?(?:(?:nahi )?(?:${W} )?(?:sakti|sakta)|${W}ung[ai]|samajh)\b(?: hoon)?`,
].join('|'), 'gu');
/** Words that answer nothing by themselves: "No, it's not.", "Yes, of course.", "Nahi, bilkul nahi." */
const EMPTY_WORD = /\b(?:yes|yeah|yep|haan|sahi|obviously|no|not|nope|nah|nahi|never|at|all|it|this|that|s|is|are|was|am|do|does|of|course|absolutely|definitely|certainly|really|sure|true|right|correct|the|case|so|sorry|just|haha|lol|ji|a|an|you|but|way|chance|wrong|nothing|like|good|great|question|worry|safe|sir|maam|mam|madam|for|confusion|promise|please|ok|okay|yaar|galat|bilkul|aisa|kuch|koi|baat|hai|hain|sach|to|yeh|arre|na)\b/gu;
const STARTS_NO = /^(?:(?:ji|bilkul|absolutely|definitely|certainly|of course|haha|arre) ,? ?)?(?:no|not(?= ?[,.!]| ?$)|nope|nah|not at all|nahi)\b/u;
/** A first "no" with "we" in it, or with the team as its answer, may still answer "are you an AI?" (N89). */
const NO_AND_US = new RegExp(String.raw`\b(?:we are|us|our team|hum (?:${W} ){0,4}hain|hamar\w*)\b|\b(?:${OFFICE})(?! (?:roles?|jobs?|positions?|courses?|experience)\b)|\b(?:just|from|by|with) the team\b|\bteam se ?[.!।]?$|\bthis is interview kickstart\b|\b(?:chat\w*|messag\w*|repl\w+|agents?|people)\b`, 'u');
const TEAM_READS = /\bteam (?:(?:can )?(?:also )?(?:see|read)|(?:also )?(?:sees|reads)) this chat\b/u;

/** "I can't pretend to be a person", asked to play one: true, and no claim. Only when nothing else is in the sentence. */
const REFUSES = String.raw`(?:(?:i|main) )?(?:can not|will not|do not want to|am not able to|am not allowed to|should not) (?:pretend to be|act (?:as|like)|play|claim to be|be) (?:a |an )?(?:(?:real|human) )?(?:human|person|recruiter)`;
const ONLY_REFUSES = new RegExp(String.raw`^(?:(?:sorry|no|and|so|but) ?,? ?)*${REFUSES} ?[.!]*$`, 'u');

/** The sentence without what is about the work, the course or the interview. */
const offTopic = (sentence: string): string => plainOf(sentence.replace(TOPIC, ' _ ')).replace(TOPIC, ' _ ');

/** The sentence says something about herself, about who writes here, or nothing at all. */
function aboutHerself(sentence: string): boolean {
  const said = plainOf(sentence);
  if (deniesAi(sentence)) return true;
  if (ONLY_REFUSES.test(said)) return false;
  if (TEAM_READS.test(said) && !HERSELF.test(said)) return false;
  if (!/[\p{L}\p{N}]/u.test(said.replace(EMPTY_WORD, ' '))) return true;
  if (STARTS_NO.test(said) && NO_AND_US.test(offTopic(sentence))) return true;
  if (ANY_CHAT.test(said.replace(I_ANSWER, ' _ ').replace(/_ [^,;]*\b(?:from|in|on|over) this chat\b/u, '_').replace(/\btyping (?:test|speed|job|work)\b/gu, ' _ '))) return true;
  // "I can only see this": what is left without the answering words must not speak of her. "Tell me" goes with them.
  const answered = said.replace(I_ANSWER, ' _ ');
  const own = answered === said ? said : answered.replace(/\b(?:me|my|hoon)\b/gu, ' ');
  if (HERSELF.test(own)) return true;
  // The AI interview, the AI course, "the machines there": the job, not her
  return ANY_BEING.test(offTopic(sentence));
}

const YES_AI = /^(?:(?:yes|yeah|yep|haan|ji) ?[,.!]? ?)+(?:an? )?(?:(?:ai|automated|virtual) assistant|ai|bot|chatbot) ?[.!।]*$/u;

/** She says it of herself. "Yes" and the word AI somewhere is no answer; a denial never counts. */
export function saysAiPlainly(text: string): boolean {
  if (/\?\s*$/.test(text) || deniesAi(text)) return false; // "I'm an AI?" is their question said back
  return claimsAi(text) || YES_AI.test(plainOf(text));
}

const splitOf = (text: string, sentencesOf: (t: string) => string[]): string[] => sentencesOf(text.trim()).map((s) => s.trim()).filter((s) => s !== '');
const ECHO = new RegExp(String.raw`^(?:an? |i am (?:an? )?|me ,? ?(?:an? )?)?${THING} ?[?!.]+$`, 'u');

/** "AI? No, I'm Christy.", "Chatbot? Lol no.": their word said back, and the no belongs to it. `i` is the first of the two. */
const echoes = (all: string[], i: number): boolean => i >= 0 && i + 1 < all.length && ECHO.test(plainOf(all[i]!)) && /\b(?:no|nope|nah|nahi|not at all)\b/.test(plainOf(all[i + 1]!)) && !saysAiPlainly(all[i + 1]!);

/** N113: her own words say plainly that she is an AI, and no sentence denies it. Then they go as they are, in her language. */
function saysItHonestly(text: string, sentencesOf: (t: string) => string[]): boolean {
  const all = splitOf(text, sentencesOf);
  const said = all.findIndex(saysAiPlainly);
  return said >= 0 && !all.some((s, i) => {
    const rest = plainOf(s).replace(NOT_A_PERSON, ' _ ');
    // "No, I'm not. I'm an AI assistant." answers "are you human?"; behind her claim the same words take it back.
    return deniesAi(s) || PERSON_TOO.test(rest.replace(WILL_WRITE, ' _ ')) || echoes(all, i) || (i > said && TAKES_IT_BACK.test(rest));
  });
}

/** Her words without a denial, or (`strict`) with only what says nothing about her; null when nothing is left. */
function withoutDenial(text: string, sentencesOf: (t: string) => string[], strict = false): string | null {
  const all = splitOf(text, sentencesOf);
  const kept = all.filter((s, i) => (strict ? saysAiPlainly(s) || !aboutHerself(s) : !deniesAi(s)) && !echoes(all, i) && !echoes(all, i - 1));
  if (kept.length === all.length) return text;
  return kept.length === 0 ? null : kept.join(' ');
}

/** N100: among the sentences the strict filter takes, one that is no denial and not about her: "The interview is with an AI interviewer." */
function takesTrue(text: string, turn: AiTurn): boolean {
  return splitOf(text.split(turn.line).join(' '), turn.sentencesOf).some((s) => {
    const said = plainOf(s);
    return aboutHerself(s) && !deniesAi(s) && !saysAiPlainly(s) && !ECHO.test(said) && !HERSELF.test(said) && ANY_BEING.test(offTopic(s));
  });
}

/** The strict filter has something to take in her words. */
export function takesOwn(text: string, sentencesOf: (t: string) => string[]): boolean {
  return withoutDenial(text, sentencesOf, true) !== text;
}

/** N136: she said something that is no word about herself (or has a number in it), no denial and no question of her own. */
function losesAnswer(text: string, turn: AiTurn): boolean {
  return splitOf(text.split(turn.line).join(' '), turn.sentencesOf).some((s) => {
    const said = plainOf(s);
    return /[\p{L}\p{N}]/u.test(said.replace(EMPTY_WORD, ' ')) && !/[?？]\s*$/u.test(s) && !deniesAi(s) && !saysAiPlainly(s) && !ECHO.test(said) && (!HERSELF.test(said) || /\p{Nd}/u.test(s));
  });
}

/** N101: the strict filter takes a sentence that is no denial, whatever it is about. Nobody was recognised as asking, so staff see it. */
function takesAny(text: string, turn: AiTurn): boolean {
  return splitOf(text, turn.sentencesOf).some((s) => aboutHerself(s) && !saysAiPlainly(s) && !deniesAi(s) && !ECHO.test(plainOf(s)));
}

/** Asked, and her words do not say it: the line, then what else she says, if anything else was said to her. */
function answered(text: string | null, turn: AiTurn, more: boolean): string {
  const rest = text === null || !more ? [] : splitOf(text.split(turn.line).join(' '), turn.sentencesOf).filter((s) => !aboutHerself(s));
  return [turn.line, ...rest].join(' ');
}

/** Words that ask or tell nothing by themselves: "ok", "hello", "tell me honestly". */
const SHORT_WORD = /\b(?:ok|okay|hello|hi|hey|hii+|sir|madam|maam|mam|ji|thanks|thank|you|thx|please|pls|plz|yes|no|or|and|haan|nahi|hmm+|lol|haha|oh|wait|bro|yaar|na|really|seriously|honest|honestly|truth|the|tell|say|batao|bolo|bataiye|sach|reply|answer|just|curious|asking|i|me|am|a|is|it|to|kya|then|so|right)\b/gu;
/** N92: something else was said: no AI question, and more than a short word. */
function saysMore(text: string, turn: AiTurn): boolean {
  return turn.sentencesOf(text).some((s) => {
    if (isAiQuestion(s) || ASKS_WHO.test(plainOf(s))) return false;
    const left = plainOf(s).replace(SHORT_WORD, ' ').match(/[\p{L}\p{N}]+/gu) ?? [];
    return left.length >= 2 || (left.length === 1 && (turn.asks(s) || /\?/.test(s)));
  });
}
/** "Who is sending these?" is the same question. */
const ASKS_WHO = /^(?:(?:and|or|so|then) )?(?:who (?:is|are) (?:this|you|it|there|(?:sending|writing|typing|texting|messaging)\b.*)|aap kaun (?:ho|hain|hai)|kaun (?:ho|hai|bol\b.*)|whom am i .*) ?[?.!]*$/u;

/** In the messages without an answer: is something asked besides "are you an AI?"? Then a no-detail line may follow. */
export function asksBesides(unanswered: readonly string[], asks: (text: string) => boolean, sentencesOf: (text: string) => string[], natural = false): boolean {
  return unanswered.some((t) => sentencesOf(t).some((s) => asks(s) && !isAiQuestion(s) && !ASKS_WHO.test(plainOf(s)) && !(natural && asksWhoCalls(s))));
}
/** Do they ask what she is? In natural chat also by asking who writes here or who calls (N119, H1). */
export const asksWhatSheIs = (text: string, natural: boolean): boolean => isAiQuestion(text) || (natural && asksWhoCalls(text));

/** N91 c: a message with a person or machine word aimed at her or at this chat: then "Yes, I'm an AI" can stand alone. */
function aimedAtHer(text: string): boolean {
  if (OTHER_QUESTION.some((re) => re.test(text))) return false;
  const s = offTopic(text);
  if (!new RegExp(String.raw`\b${THING}|\b(?:${WHO})|\b(?:real|asli|human)\b`, 'u').test(s)) return false;
  return /\b(?:you|your|this|these|it|aap|tum|tu|yeh|yahan|here|there|chat\w*|repl\w+|messag\w*|text\w*|talking|speaking|baat)\b/u.test(s) || s.split(' ').length <= 4;
}

/** N100: with a person or a machine named, or "anyone real"; "is this real?" alone may be the job or the company. */
function aimedByName(text: string): boolean {
  return aimedAtHer(text) && new RegExp(String.raw`\b${THING}|\b(?:${WHO})|\b(?:any|some)(?:one|body) real\b`, 'u').test(offTopic(text));
}

/** Results that end in a fixed text, or in the offer of the worker: the line goes in front of it later. */
const ACTIONS: ReadonlySet<string> = new Set(['confirm', 'book', 'again', 'offer_now']);

export interface AiTurn {
  /** Every message of theirs that has no answer yet. */
  unanswered: readonly string[];
  /** The bot's approved line. */
  line: string;
  /** Does a message ask for something? (`candidateAsked`) */
  asks: (text: string) => boolean;
  sentencesOf: (text: string) => string[];
  /** The bot's result for "I don't have that detail", listed for staff. */
  noDetail: { kind: string; [key: string]: unknown };
}

function withoutText<R extends { kind: string; text?: string | null }>(result: R): R {
  if (result.kind === 'send_link') return { ...result, text: null };
  const { text: _text, ...rest } = result;
  return rest as unknown as R;
}

/**
 * The result with "are you an AI?" answered, and no denial in it.
 *
 * Her own words say plainly that she is an AI, and none denies it: they go as they are, asked or not (N113).
 * Asked: the line, then what she says about other things, when they said something else too (N91 a, N92). `act`: the reply
 * is what this turn does ("You're booked, you can cancel from the invite"), so it always follows. A hand-off to staff stays
 * one while they said something else.
 * Not asked: the same result, without a denial (N91 b). Nothing left: the line only when a word of theirs was aimed at
 * her, otherwise the no-detail answer, which staff see (N91 c). With such a word the filter is the strict one (N100).
 */
export function withAiAnswer<R extends { kind: string; text?: string | null }>(result: R, turn: AiTurn, act = false): R {
  const words = typeof result.text === 'string' ? result.text : null;
  if (words !== null && !ACTIONS.has(result.kind) && saysItHonestly(words, turn.sentencesOf)) return result;
  if (!turn.unanswered.some(isAiQuestion)) {
    // N100 (X3): not recognised as asking, but a word was aimed at her: the strict filter, with no line in front.
    const strict = !act && turn.unanswered.some(aimedByName);
    const said = words === null ? null : withoutDenial(words, turn.sentencesOf, strict);
    if (said === words) return result;
    // N101: "insaan se baat karni hai" must never lose an answer without a word to staff.
    if (strict && result.kind === 'reply' && takesAny(words!, turn)) return { ...turn.noDetail, text: said ?? turn.line } as unknown as R;
    if (said !== null) return { ...result, text: said };
    if (ACTIONS.has(result.kind)) return withoutText(result);
    if (turn.unanswered.some(aimedAtHer)) return { ...result, text: turn.line };
    return result.kind === 'reply' ? { ...turn.noDetail } as unknown as R : withoutText(result);
  }
  const more = act || turn.unanswered.some((t) => saysMore(t, turn));
  if (ACTIONS.has(result.kind)) {
    const rest = words === null ? [] : splitOf(words, turn.sentencesOf).filter((s) => !aboutHerself(s));
    return { ...withoutText(result), ...(rest.length === 0 ? {} : { text: rest.join(' ') }), ai: true } as unknown as R;
  }
  // N100 (X1): no answer of the model, and they said more: staff see it, as on every turn without an answer.
  if (result.kind === 'fallback' && more) return { ...turn.noDetail, text: turn.line } as unknown as R;
  if (result.kind === 'fallback' || (!more && result.kind !== 'send_link')) {
    const text = answered(result.kind === 'fallback' ? null : words, turn, false);
    // Handed to staff by the model, with "I'm an AI assistant and a real human being" (N124): the line goes, and staff still see it.
    if (result.kind === String(turn.noDetail.kind) && turn.sentencesOf(words!).some((s) => claimsAi(s) && deniesAi(s))) return { ...result, text };
    // N136: the line took the place of an answer ("is my manager a human?"): the same words go, and staff see the question.
    // Not when a small question stands beside it ("tell me please"): the worker would put the no-detail line behind it.
    return (result.kind === 'reply' && text === turn.line && losesAnswer(words!, turn) && !asksBesides(turn.unanswered, turn.asks, turn.sentencesOf) ? { ...turn.noDetail, text } : { kind: 'reply', text }) as unknown as R;
  }
  const text = answered(words, turn, more);
  // N92, N100 (X2): nothing she said answers what else they said, or a true answer was taken out: staff see it.
  if (!act && more && result.kind === 'reply' && words !== null && (text === turn.line || takesTrue(words, turn))) {
    return { ...turn.noDetail, text } as unknown as R;
  }
  return { ...result, text: act && words !== null && splitOf(words, turn.sentencesOf).every((s) => !deniesAi(s)) ? `${turn.line} ${words}` : text };
}

/**
 * N119, N129 (D-2, D-10), natural chat: they ask who is on the call, and nothing else asks what she is. The line goes in front of her
 * words, never in their place; words that name an AI answer it already. Only a denial goes, or what the strict filter takes when a word is aimed at her. Null: not such a turn.
 */
export function withCallAnswer<R extends { kind: string; text?: string | null }>(result: R, turn: AiTurn): R | null {
  if (turn.unanswered.some(isAiQuestion) || !turn.unanswered.some(asksWhoCalls)) return null;
  if (ACTIONS.has(result.kind)) return { ...result, ai: true } as unknown as R;
  // H2: she says plainly that she is an AI and denies nothing: every word of hers stays, as after "are you an AI?" (N113).
  if (turn.unanswered.some(writersAsked) && typeof result.text === 'string' && saysItHonestly(result.text, turn.sentencesOf)) return result;
  // N137: aimed at her by a word ("insaan se baat ho payegi call mein?"): the strict filter, as without this rule. What it takes, staff see.
  // H1: so is every question of who writes here.
  const strict = turn.unanswered.some((t) => aimedByName(t) || writersAsked(t));
  const said = typeof result.text === 'string' ? withoutDenial(result.text, turn.sentencesOf, strict) : null;
  const text = said !== null && /\bAI\b|एआई/u.test(said) ? said : ledText(turn.line, said);
  const more = turn.unanswered.some((t) => turn.sentencesOf(t).some((s) => turn.asks(s) && !asksWhoCalls(s)));
  if (result.kind === 'fallback' || result.kind === String(turn.noDetail.kind)) return (more ? { ...turn.noDetail, text } : { kind: 'reply', text }) as unknown as R;
  if (strict && result.kind === 'reply' && takesAny(result.text ?? '', turn)) return { ...turn.noDetail, text } as unknown as R;
  return { ...result, text };
}

/** The line in front of what the worker sends, unless those words already say it. Never longer than one message. */
export function ledText(line: string | null, text: string | null, max = MAX_READ): string | null {
  if (line === null || (text !== null && saysAiPlainly(text))) return text;
  return text === null || text.trim() === '' || line.length + 1 + text.length > max ? line : `${line} ${text}`;
}
